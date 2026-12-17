# Servicio de notificaciones multicanal

Cola de notificaciones con plantillas, canales de correo, SMS y webhook, politica de reintento con espera creciente, carta muerta y trazabilidad de cada envio.

![CI](https://github.com/Chencho2323/api-notificaciones/actions/workflows/ci.yml/badge.svg)
![Licencia](https://img.shields.io/badge/licencia-MIT-03A8FA?style=flat-square)

**Stack:** Node.js 24 · SQLite · node --test

## Que resuelve

Este repositorio es parte del portafolio publico de
[InheritDevs](https://inheritdevs.com/): software empresarial que funciona en
produccion. El codigo esta aqui para que se pueda leer, ejecutar y auditar.

- Codigo completo, no un ejemplo recortado.
- Pruebas que corren en cada push (`npm test`, `phpunit` o `pytest`, segun el
  stack) y en cada pull request.
- Sin dependencias ocultas: lo que dice el README es lo que hace falta.

## Instalacion

```bash
git clone https://github.com/Chencho2323/api-notificaciones.git
cd api-notificaciones
```

Los comandos exactos de instalacion y ejecucion estan en la seccion siguiente.

## Uso

### Servicio HTTP

```bash
PORT=3000 BASE_DE_DATOS=notificaciones.db node src/api.js
```

La API habla JSON y no trae dependencias. Las rutas son:

```
GET  /                     indice de rutas
GET  /salud                comprobacion de vida
GET  /canales              canales registrados
GET  /plantillas?clave=    versiones de una plantilla
POST /notificaciones       encolar
GET  /notificaciones?estado=&limite=   listado
GET  /notificaciones/:id   detalle con sus intentos
POST /notificaciones/:id/intentos      forzar un intento
POST /procesar             atender la tanda lista
GET  /carta-muerta         notificaciones que agotaron los reintentos
```

Encolar acepta `plantillaId` o `clavePlantilla`, y `canalId` o el nombre del canal:

```bash
curl -X POST http://127.0.0.1:3000/notificaciones \
  -H 'content-type: application/json' \
  -d '{"clavePlantilla":"aviso","canal":"avisos internos","destinatario":"sistema-ventas","variables":{"nombre":"Ana"}}'
```

Los adaptadores de canal llevan configuracion que no vive en la base. Al montar el
servidor se inyectan con `crearServidor({ base, politica, adaptadores })`, donde
`adaptadores` es un mapa por tipo (`webhook`, `correo`, `sms`) o por nombre de canal.

Un error de datos responde `400` con `codigo` y `mensaje`; lo que no existe responde
`404`; las variables que faltan para renderizar responden `422`.

### Como modulos ES

El paquete expone sus piezas como modulos ES. La cola se maneja en tres pasos:
encolar, intentar y dejar que la politica agende el reintento.

```js
import { abrirBase } from './src/esquema.js';
import { crearAdaptador } from './src/canales.js';
import { encolar, politicaDeReintento, procesarPendientes } from './src/cola.js';

const base = abrirBase('notificaciones.db');
const politica = politicaDeReintento({ maxIntentos: 4, esperaBaseMs: 30_000, factor: 2 });
const adaptador = crearAdaptador('webhook', { url: 'https://ejemplo.test/hook' });

const creada = encolar(base, { plantillaId: 1, canalId: 1, destinatario: 'sistema-ventas' });
await procesarPendientes(base, { adaptador, politica });
```

Un fallo de entrega deja la notificacion en `fallida` con la hora del proximo
intento en `proximo_intento_en`; la espera crece con cada intento. Cuando se
agotan los intentos, o cuando el canal tiene un error de configuracion, la
notificacion pasa a `carta_muerta` y sale de la cola (`cartaMuerta(base)` las
lista).

## Pruebas

```bash
# el comando exacto lo declara el proyecto en verificar.sh
./verificar.sh
```

## Estructura

```
src/        codigo de la aplicacion
  api.js        servidor HTTP con las rutas REST
  canales.js    adaptadores de webhook, correo y SMS
  cola.js       encolar, intentar y politica de reintento
  esquema.js    base SQLite y migraciones
  plantillas.js motor de plantillas con version
test(s)/    pruebas automaticas
```

## Licencia

MIT. Ver `LICENSE`.
