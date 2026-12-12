// Pruebas de la estructura base del proyecto.
// Comprueban que el manifiesto es coherente y que el punto de entrada
// responde con la identidad del paquete.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { nombre, version, describir } from '../src/index.js';

const RAIZ = join(dirname(fileURLToPath(import.meta.url)), '..');

function leerManifiesto() {
  return JSON.parse(readFileSync(join(RAIZ, 'package.json'), 'utf8'));
}

test('el manifiesto declara el nombre del proyecto', () => {
  const manifiesto = leerManifiesto();
  assert.equal(manifiesto.name, 'api-notificaciones');
});

test('el manifiesto declara el script de pruebas', () => {
  const manifiesto = leerManifiesto();
  assert.ok(manifiesto.scripts, 'el manifiesto debe traer scripts');
  assert.ok(manifiesto.scripts.test, 'el script test es obligatorio');
  assert.match(manifiesto.scripts.test, /node --test/);
});

test('el punto de entrada expone nombre y version', () => {
  const manifiesto = leerManifiesto();
  assert.equal(nombre, manifiesto.name);
  assert.equal(version, manifiesto.version);
});

test('describir arma la cadena con nombre y version', () => {
  assert.equal(describir(), `${nombre} ${version}`);
});

test('la linea de comandos imprime la descripcion', () => {
  const salida = execFileSync(process.execPath, [join(RAIZ, 'src', 'index.js')], {
    encoding: 'utf8',
  }).trim();
  assert.equal(salida, `${nombre} ${version}`);
});
