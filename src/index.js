// Punto de entrada del servicio de notificaciones multicanal.
// Por ahora solo expone la identidad del paquete; las piezas de la cola
// (plantillas, canales, reintentos) llegan en las tareas siguientes.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const RAIZ = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Lee el manifiesto del paquete una sola vez. */
function leerManifiesto() {
  const texto = readFileSync(join(RAIZ, 'package.json'), 'utf8');
  return JSON.parse(texto);
}

const manifiesto = leerManifiesto();

export const nombre = manifiesto.name;
export const version = manifiesto.version;

/** Descripcion corta que usan la CLI y los registros de arranque. */
export function describir() {
  return `${nombre} ${version}`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.stdout.write(`${describir()}\n`);
}
