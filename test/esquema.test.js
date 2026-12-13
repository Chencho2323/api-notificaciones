// Pruebas del esquema SQLite: tablas, llaves foraneas, restricciones y
// versionado. Cada prueba trabaja sobre una base en memoria para no dejar
// archivos sueltos.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { abrirBase, migrar, tablas, VERSION_ESQUEMA } from '../src/esquema.js';

/** Inserta un canal y una plantilla de apoyo; devuelve sus ids. */
function sembrar(base) {
  const canal = base
    .prepare("INSERT INTO canal (nombre, tipo) VALUES ('correo principal', 'correo')")
    .run();
  const plantilla = base
    .prepare("INSERT INTO plantilla (clave, version, asunto, cuerpo) VALUES ('bienvenida', 1, 'Hola', 'Hola {{nombre}}')")
    .run();
  return { canalId: Number(canal.lastInsertRowid), plantillaId: Number(plantilla.lastInsertRowid) };
}

test('la migracion crea las cuatro tablas del dominio', () => {
  const base = abrirBase();
  assert.deepEqual(tablas(base), ['canal', 'intento', 'notificacion', 'plantilla']);
  base.close();
});

test('la version del esquema queda marcada y la migracion es idempotente', () => {
  const base = abrirBase();
  const version = Number(base.prepare('PRAGMA user_version').get().user_version);
  assert.equal(version, VERSION_ESQUEMA);
  assert.equal(migrar(base), false, 'la segunda pasada no debe migrar nada');
  base.close();
});

test('una base con una version futura se rechaza', () => {
  const base = abrirBase();
  base.exec(`PRAGMA user_version = ${VERSION_ESQUEMA + 1}`);
  assert.throws(() => migrar(base), /esquema/);
  base.close();
});

test('canal exige un tipo valido y un nombre unico', () => {
  const base = abrirBase();
  base.prepare("INSERT INTO canal (nombre, tipo) VALUES ('sms uno', 'sms')").run();
  assert.throws(
    () => base.prepare("INSERT INTO canal (nombre, tipo) VALUES ('paloma', 'paloma')").run(),
    /CHECK/,
  );
  assert.throws(
    () => base.prepare("INSERT INTO canal (nombre, tipo) VALUES ('sms uno', 'sms')").run(),
    /UNIQUE/,
  );
  base.close();
});

test('plantilla versiona por clave y exige cuerpo', () => {
  const base = abrirBase();
  base.prepare("INSERT INTO plantilla (clave, version, cuerpo) VALUES ('aviso', 1, 'v1')").run();
  base.prepare("INSERT INTO plantilla (clave, version, cuerpo) VALUES ('aviso', 2, 'v2')").run();
  assert.throws(
    () => base.prepare("INSERT INTO plantilla (clave, version, cuerpo) VALUES ('aviso', 2, 'repetida')").run(),
    /UNIQUE/,
  );
  assert.throws(
    () => base.prepare("INSERT INTO plantilla (clave, version) VALUES ('sin cuerpo', 1)").run(),
    /NOT NULL/,
  );
  base.close();
});

test('la notificacion arranca pendiente y valida destinatario y variables', () => {
  const base = abrirBase();
  const { canalId, plantillaId } = sembrar(base);

  const resultado = base
    .prepare('INSERT INTO notificacion (plantilla_id, canal_id, destinatario) VALUES (?, ?, ?)')
    .run(plantillaId, canalId, 'ana@example.com');
  const fila = base
    .prepare('SELECT * FROM notificacion WHERE id = ?')
    .get(Number(resultado.lastInsertRowid));

  assert.equal(fila.estado, 'pendiente');
  assert.equal(fila.variables_json, '{}');
  assert.equal(fila.destinatario, 'ana@example.com');

  assert.throws(
    () => base.prepare('INSERT INTO notificacion (plantilla_id, canal_id, destinatario) VALUES (?, ?, ?)')
      .run(plantillaId, canalId, '   '),
    /CHECK/,
  );
  assert.throws(
    () => base.prepare('INSERT INTO notificacion (plantilla_id, canal_id, destinatario, variables_json) VALUES (?, ?, ?, ?)')
      .run(plantillaId, canalId, 'ana@example.com', 'no-es-json'),
    /CHECK/,
  );
  base.close();
});

test('la notificacion exige canal y plantilla existentes', () => {
  const base = abrirBase();
  const { canalId, plantillaId } = sembrar(base);
  assert.throws(
    () => base.prepare('INSERT INTO notificacion (plantilla_id, canal_id, destinatario) VALUES (?, ?, ?)')
      .run(999, canalId, 'ana@example.com'),
    /FOREIGN KEY/,
  );
  assert.throws(
    () => base.prepare('INSERT INTO notificacion (plantilla_id, canal_id, destinatario) VALUES (?, ?, ?)')
      .run(plantillaId, 999, 'ana@example.com'),
    /FOREIGN KEY/,
  );
  base.close();
});

test('intento numera por notificacion e impide repetir el numero', () => {
  const base = abrirBase();
  const { canalId, plantillaId } = sembrar(base);
  const notificacionId = Number(
    base
      .prepare('INSERT INTO notificacion (plantilla_id, canal_id, destinatario) VALUES (?, ?, ?)')
      .run(plantillaId, canalId, 'ana@example.com').lastInsertRowid,
  );

  base.prepare("INSERT INTO intento (notificacion_id, numero, estado) VALUES (?, 1, 'fallido')").run(notificacionId);
  base.prepare("INSERT INTO intento (notificacion_id, numero, estado, detalle) VALUES (?, 2, 'exitoso', 'entregado')").run(notificacionId);

  assert.throws(
    () => base.prepare("INSERT INTO intento (notificacion_id, numero, estado) VALUES (?, 2, 'fallido')").run(notificacionId),
    /UNIQUE/,
  );
  assert.throws(
    () => base.prepare("INSERT INTO intento (notificacion_id, numero, estado) VALUES (?, 3, 'otro')").run(notificacionId),
    /CHECK/,
  );
  base.close();
});

test('borrar la notificacion arrastra sus intentos', () => {
  const base = abrirBase();
  const { canalId, plantillaId } = sembrar(base);
  const notificacionId = Number(
    base
      .prepare('INSERT INTO notificacion (plantilla_id, canal_id, destinatario) VALUES (?, ?, ?)')
      .run(plantillaId, canalId, 'ana@example.com').lastInsertRowid,
  );
  base.prepare("INSERT INTO intento (notificacion_id, numero, estado) VALUES (?, 1, 'fallido')").run(notificacionId);

  base.prepare('DELETE FROM notificacion WHERE id = ?').run(notificacionId);
  const restantes = base.prepare('SELECT COUNT(*) AS total FROM intento').get();
  assert.equal(restantes.total, 0);
  base.close();
});
