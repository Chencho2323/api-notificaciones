// Pruebas del motor de plantillas: versionado por clave, relleno de
// variables y renderizado final contra la base.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { abrirBase } from '../src/esquema.js';
import {
  guardarPlantilla,
  obtenerPlantilla,
  renderizar,
  renderizarPlantilla,
  variablesDe,
  versionesDe,
} from '../src/plantillas.js';

test('guardarPlantilla calcula la version siguiente por clave', () => {
  const base = abrirBase();
  const primera = guardarPlantilla(base, { clave: 'bienvenida', cuerpo: 'Hola {{nombre}}' });
  const segunda = guardarPlantilla(base, { clave: 'bienvenida', cuerpo: 'Hola de nuevo {{nombre}}' });
  const otra = guardarPlantilla(base, { clave: 'cierre', cuerpo: 'Hasta pronto' });

  assert.equal(primera.version, 1);
  assert.equal(segunda.version, 2);
  assert.equal(otra.version, 1);
  assert.notEqual(primera.id, segunda.id);
  base.close();
});

test('obtenerPlantilla devuelve la ultima version o una concreta', () => {
  const base = abrirBase();
  guardarPlantilla(base, { clave: 'aviso', cuerpo: 'v1' });
  guardarPlantilla(base, { clave: 'aviso', cuerpo: 'v2' });

  assert.equal(obtenerPlantilla(base, 'aviso').cuerpo, 'v2');
  assert.equal(obtenerPlantilla(base, 'aviso', 1).cuerpo, 'v1');
  assert.equal(obtenerPlantilla(base, 'no-existe'), null);
  assert.equal(obtenerPlantilla(base, 'aviso', 9), null);
  base.close();
});

test('versionesDe lista de la mas nueva a la mas vieja', () => {
  const base = abrirBase();
  guardarPlantilla(base, { clave: 'factura', cuerpo: 'a' });
  guardarPlantilla(base, { clave: 'factura', cuerpo: 'b' });
  guardarPlantilla(base, { clave: 'factura', cuerpo: 'c' });

  assert.deepEqual(versionesDe(base, 'factura').map((fila) => fila.version), [3, 2, 1]);
  base.close();
});

test('una version repetida explicita choca con la llave unica', () => {
  const base = abrirBase();
  guardarPlantilla(base, { clave: 'pago', cuerpo: 'x', version: 1 });
  assert.throws(
    () => guardarPlantilla(base, { clave: 'pago', cuerpo: 'y', version: 1 }),
    /UNIQUE/,
  );
  base.close();
});

test('la clave y el cuerpo se validan antes de tocar la base', () => {
  const base = abrirBase();
  assert.throws(() => guardarPlantilla(base, { clave: '', cuerpo: 'x' }), /clave/);
  assert.throws(() => guardarPlantilla(base, { clave: 'con espacio', cuerpo: 'x' }), /espacios/);
  assert.throws(() => guardarPlantilla(base, { clave: 'ok' }), /cuerpo/);
  assert.equal(versionesDe(base, 'ok').length, 0, 'nada se guardo tras los errores');
  base.close();
});

test('variablesDe descubre los nombres una sola vez y en orden', () => {
  assert.deepEqual(
    variablesDe('Hola {{ nombre }}, su pedido {{pedido}} va para {{nombre}}'),
    ['nombre', 'pedido'],
  );
  assert.deepEqual(variablesDe('sin variables'), []);
});

test('renderizar rellena variables simples y con ruta punteada', () => {
  const texto = renderizar('Hola {{nombre}}, su pedido {{ pedido.codigo }} llego a {{ciudad}}', {
    nombre: 'Ana',
    pedido: { codigo: 'A-17' },
    ciudad: 'Medellin',
  });
  assert.equal(texto, 'Hola Ana, su pedido A-17 llego a Medellin');
});

test('renderizar convierte numeros y booleanos a texto', () => {
  assert.equal(renderizar('Total {{total}}', { total: 1200 }), 'Total 1200');
  assert.equal(renderizar('Activo {{activo}}', { activo: false }), 'Activo false');
});

test('renderizar falla si falta una variable y las nombra todas', () => {
  assert.throws(
    () => renderizar('{{uno}} y {{dos}}', { uno: 'a' }),
    /Faltan variables.*dos/,
  );
  assert.throws(() => renderizar('{{vacio}}', { vacio: '' }), /Faltan variables.*vacio/);
});

test('renderizar rechaza valores que no son simples', () => {
  assert.throws(
    () => renderizar('{{lista}}', { lista: [1, 2] }),
    /valor simple/,
  );
});

test('renderizarPlantilla devuelve asunto y cuerpo listos', () => {
  const base = abrirBase();
  guardarPlantilla(base, {
    clave: 'confirmacion',
    asunto: 'Pedido {{codigo}}',
    cuerpo: 'Gracias {{nombre}}, su pedido {{codigo}} esta en camino.',
  });
  guardarPlantilla(base, {
    clave: 'confirmacion',
    asunto: 'Pedido {{codigo}}',
    cuerpo: 'Gracias {{nombre}}, su pedido {{codigo}} salio hoy.',
  });

  const ultima = renderizarPlantilla(base, 'confirmacion', { nombre: 'Ana', codigo: 'A-17' });
  assert.equal(ultima.version, 2);
  assert.equal(ultima.asunto, 'Pedido A-17');
  assert.equal(ultima.cuerpo, 'Gracias Ana, su pedido A-17 salio hoy.');

  const primera = renderizarPlantilla(base, 'confirmacion', { nombre: 'Ana', codigo: 'A-17' }, 1);
  assert.equal(primera.version, 1);
  assert.equal(primera.cuerpo, 'Gracias Ana, su pedido A-17 esta en camino.');
  base.close();
});

test('renderizarPlantilla explica cuando la plantilla no existe', () => {
  const base = abrirBase();
  assert.throws(() => renderizarPlantilla(base, 'fantasma', {}), /No existe la plantilla/);
  base.close();
});
