// Esquema de la base SQLite del servicio de notificaciones.
// Cuatro tablas sostienen la cola: el canal por donde sale el mensaje, la
// plantilla con sus versiones, la notificacion encolada y cada intento de
// entrega. La version del esquema vive en `PRAGMA user_version` para poder
// migrar sin adivinar el estado de una base existente.

import { DatabaseSync } from 'node:sqlite';

export const VERSION_ESQUEMA = 2;

// Orden de creacion: primero las tablas sin dependencias, despues las que
// apuntan a ellas. Un solo texto para que la migracion sea atomica dentro de
// una transaccion.
const SQL_ESQUEMA = `
CREATE TABLE canal (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  nombre      TEXT    NOT NULL UNIQUE,
  tipo        TEXT    NOT NULL CHECK (tipo IN ('webhook', 'correo', 'sms')),
  activo      INTEGER NOT NULL DEFAULT 1 CHECK (activo IN (0, 1)),
  creado_en   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE plantilla (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  clave       TEXT    NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  asunto      TEXT,
  cuerpo      TEXT    NOT NULL,
  creado_en   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (clave, version)
);

CREATE INDEX idx_plantilla_clave ON plantilla (clave);

CREATE TABLE notificacion (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  plantilla_id   INTEGER NOT NULL REFERENCES plantilla (id),
  canal_id       INTEGER NOT NULL REFERENCES canal (id),
  destinatario   TEXT    NOT NULL CHECK (length(trim(destinatario)) > 0),
  variables_json TEXT    NOT NULL DEFAULT '{}' CHECK (json_valid(variables_json)),
  estado         TEXT    NOT NULL DEFAULT 'pendiente'
                         CHECK (estado IN ('pendiente', 'enviada', 'fallida', 'carta_muerta')),
  creado_en      TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  actualizado_en TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX idx_notificacion_estado ON notificacion (estado, id);
CREATE INDEX idx_notificacion_canal ON notificacion (canal_id);

CREATE TABLE intento (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  notificacion_id INTEGER NOT NULL REFERENCES notificacion (id) ON DELETE CASCADE,
  numero         INTEGER NOT NULL CHECK (numero > 0),
  estado         TEXT    NOT NULL CHECK (estado IN ('exitoso', 'fallido')),
  detalle        TEXT,
  creado_en      TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (notificacion_id, numero)
);

CREATE INDEX idx_intento_notificacion ON intento (notificacion_id, numero);
`;

// Migracion 2: la cola necesita saber cuando toca el proximo intento sin
// recorrer la tabla de intentos en cada pasada.
const SQL_MIGRACION_2 = `
ALTER TABLE notificacion ADD COLUMN proximo_intento_en TEXT;
CREATE INDEX idx_notificacion_proximo ON notificacion (estado, proximo_intento_en);
`;

/**
 * Abre una base SQLite aplicando el esquema si hace falta.
 * `ruta` acepta una ruta de archivo o ':memory:' para las pruebas.
 * Devuelve la conexion ya lista para usar.
 */
export function abrirBase(ruta = ':memory:') {
  const base = new DatabaseSync(ruta);
  base.exec('PRAGMA foreign_keys = ON');
  migrar(base);
  return base;
}

/** Aplica las migraciones pendientes segun `PRAGMA user_version`. */
export function migrar(base) {
  const fila = base.prepare('PRAGMA user_version').get();
  const versionActual = Number(fila.user_version ?? 0);

  if (versionActual > VERSION_ESQUEMA) {
    throw new Error(
      `La base usa el esquema ${versionActual} y este programa entiende hasta el ${VERSION_ESQUEMA}.`,
    );
  }
  if (versionActual === VERSION_ESQUEMA) {
    return false;
  }

  base.exec('BEGIN');
  try {
    if (versionActual < 1) {
      base.exec(SQL_ESQUEMA);
    }
    if (versionActual < 2) {
      base.exec(SQL_MIGRACION_2);
    }
    base.exec(`PRAGMA user_version = ${VERSION_ESQUEMA}`);
    base.exec('COMMIT');
  } catch (error) {
    base.exec('ROLLBACK');
    throw error;
  }
  return true;
}

/** Nombres de las tablas de usuario, ordenados, utiles para diagnostico. */
export function tablas(base) {
  return base
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all()
    .map((fila) => fila.name);
}
