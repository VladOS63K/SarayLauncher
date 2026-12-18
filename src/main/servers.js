'use strict';

/**
 * Минимальный NBT для `servers.dat`: файл хранится НЕсжатым (в отличие от level.dat),
 * поэтому читаем/пишем сырой NBT и сохраняем все незнакомые теги как есть,
 * чтобы не потерять чужие серверы, иконки и новые поля Minecraft.
 */

const fsp = require('node:fs/promises');
const path = require('node:path');
const { pathExists } = require('./util');

const TAG = {
  End: 0,
  Byte: 1,
  Short: 2,
  Int: 3,
  Long: 4,
  Float: 5,
  Double: 6,
  ByteArray: 7,
  String: 8,
  List: 9,
  Compound: 10,
  IntArray: 11,
  LongArray: 12,
};

class Reader {
  constructor(buffer) {
    this.buffer = buffer;
    this.offset = 0;
  }

  need(bytes) {
    if (this.offset + bytes > this.buffer.length) {
      throw new Error(`NBT оборван на байте ${this.offset}`);
    }
  }

  u8() {
    this.need(1);
    return this.buffer.readUInt8(this.offset++);
  }

  i16() {
    this.need(2);
    const value = this.buffer.readInt16BE(this.offset);
    this.offset += 2;
    return value;
  }

  i32() {
    this.need(4);
    const value = this.buffer.readInt32BE(this.offset);
    this.offset += 4;
    return value;
  }

  i64() {
    this.need(8);
    const value = this.buffer.readBigInt64BE(this.offset);
    this.offset += 8;
    return value;
  }

  f32() {
    this.need(4);
    const value = this.buffer.readFloatBE(this.offset);
    this.offset += 4;
    return value;
  }

  f64() {
    this.need(8);
    const value = this.buffer.readDoubleBE(this.offset);
    this.offset += 8;
    return value;
  }

  bytes(length) {
    this.need(length);
    const value = this.buffer.subarray(this.offset, this.offset + length);
    this.offset += length;
    return value;
  }

  string() {
    const length = this.buffer.readUInt16BE(this.offset);
    this.offset += 2;
    return this.bytes(length).toString('utf8');
  }
}

function readPayload(reader, type) {
  switch (type) {
    case TAG.Byte: return reader.u8() << 24 >> 24; // знаковый байт
    case TAG.Short: return reader.i16();
    case TAG.Int: return reader.i32();
    case TAG.Long: return reader.i64();
    case TAG.Float: return reader.f32();
    case TAG.Double: return reader.f64();
    case TAG.ByteArray: {
      const length = reader.i32();
      return Buffer.from(reader.bytes(Math.max(0, length)));
    }
    case TAG.String: return reader.string();
    case TAG.List: {
      const elementType = reader.u8();
      const length = reader.i32();
      const items = [];
      for (let i = 0; i < length; i += 1) {
        items.push({ type: elementType, value: readPayload(reader, elementType) });
      }
      return { elementType, items };
    }
    case TAG.Compound: {
      const fields = [];
      for (;;) {
        const fieldType = reader.u8();
        if (fieldType === TAG.End) break;
        const name = reader.string();
        fields.push([name, { type: fieldType, value: readPayload(reader, fieldType) }]);
      }
      return fields;
    }
    case TAG.IntArray: {
      const length = reader.i32();
      const items = new Int32Array(Math.max(0, length));
      for (let i = 0; i < items.length; i += 1) items[i] = reader.i32();
      return items;
    }
    case TAG.LongArray: {
      const length = reader.i32();
      const items = new BigInt64Array(Math.max(0, length));
      for (let i = 0; i < items.length; i += 1) items[i] = reader.i64();
      return items;
    }
    default:
      throw new Error(`Неизвестный тип NBT: ${type}`);
  }
}

/** Разбирает NBT-документ и возвращает корневой тег { type, value }. */
function parse(buffer) {
  const reader = new Reader(buffer);
  const type = reader.u8();
  if (type !== TAG.Compound) throw new Error('Корневой тег servers.dat должен быть Compound');
  reader.string(); // имя корня (обычно пустое)
  return { type: TAG.Compound, value: readPayload(reader, TAG.Compound) };
}

class Writer {
  constructor() {
    this.chunks = [];
  }

  push(buffer) {
    this.chunks.push(buffer);
  }

  u8(value) {
    this.push(Buffer.from([value & 0xff]));
  }

  i16(value) {
    const buffer = Buffer.allocUnsafe(2);
    buffer.writeInt16BE(value, 0);
    this.push(buffer);
  }

  i32(value) {
    const buffer = Buffer.allocUnsafe(4);
    buffer.writeInt32BE(value, 0);
    this.push(buffer);
  }

  i64(value) {
    const buffer = Buffer.allocUnsafe(8);
    buffer.writeBigInt64BE(BigInt(value), 0);
    this.push(buffer);
  }

  f32(value) {
    const buffer = Buffer.allocUnsafe(4);
    buffer.writeFloatBE(value, 0);
    this.push(buffer);
  }

  f64(value) {
    const buffer = Buffer.allocUnsafe(8);
    buffer.writeDoubleBE(value, 0);
    this.push(buffer);
  }

  string(value) {
    const raw = Buffer.from(String(value), 'utf8');
    if (raw.length > 0xffff) throw new Error('Слишком длинная строка для NBT');
    const length = Buffer.allocUnsafe(2);
    length.writeUInt16BE(raw.length, 0);
    this.push(length);
    this.push(raw);
  }

  result() {
    return Buffer.concat(this.chunks);
  }
}

function writePayload(writer, type, value) {
  switch (type) {
    case TAG.Byte: writer.u8(value); break;
    case TAG.Short: writer.i16(value); break;
    case TAG.Int: writer.i32(value); break;
    case TAG.Long: writer.i64(value); break;
    case TAG.Float: writer.f32(value); break;
    case TAG.Double: writer.f64(value); break;
    case TAG.ByteArray:
      writer.i32(value.length);
      writer.push(Buffer.from(value));
      break;
    case TAG.String: writer.string(value); break;
    case TAG.List: {
      writer.u8(value.elementType);
      writer.i32(value.items.length);
      for (const item of value.items) writePayload(writer, item.type, item.value);
      break;
    }
    case TAG.Compound: {
      for (const [name, tag] of value) {
        writer.u8(tag.type);
        writer.string(name);
        writePayload(writer, tag.type, tag.value);
      }
      writer.u8(TAG.End);
      break;
    }
    case TAG.IntArray:
      writer.i32(value.length);
      for (const item of value) writer.i32(item);
      break;
    case TAG.LongArray:
      writer.i32(value.length);
      for (const item of value) writer.i64(item);
      break;
    default:
      throw new Error(`Неизвестный тип NBT: ${type}`);
  }
}

function serialize(root) {
  const writer = new Writer();
  writer.u8(root.type);
  writer.string('');
  writePayload(writer, root.type, root.value);
  return writer.result();
}

/* ---------- helpers над тегами ---------- */

function compoundTag(fields = []) {
  return { type: TAG.Compound, value: fields };
}

function stringTag(value) {
  return { type: TAG.String, value: String(value) };
}

function byteTag(value) {
  return { type: TAG.Byte, value: Number(value) };
}

function listTag(elementType, items = []) {
  return { type: TAG.List, value: { elementType, items } };
}

function getField(compound, name) {
  if (!compound || compound.type !== TAG.Compound) return null;
  const found = compound.value.find(([key]) => key === name);
  return found ? found[1] : null;
}

function setField(compound, name, tag) {
  const found = compound.value.find(([key]) => key === name);
  if (found) found[1] = tag;
  else compound.value.push([name, tag]);
}

function getString(compound, name) {
  const tag = getField(compound, name);
  return tag && tag.type === TAG.String ? tag.value : null;
}

/** «130.61.178.90», «130.61.178.90:25565» и «130.61.178.90:25565 » считаем одним сервером. */
function normalizeAddress(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/^minecraft:\/\//, '')
    .replace(/:25565$/, '');
}

function serverEntryTag(name, ip) {
  return compoundTag([
    ['hidden', byteTag(0)],
    ['ip', stringTag(ip)],
    ['name', stringTag(name)],
  ]);
}

/** Список серверов из разобранного файла (только чтение). */
function listServers(root) {
  const servers = getField(root, 'servers');
  if (!servers || servers.type !== TAG.List) return [];
  return servers.value.items
    .filter((entry) => entry && entry.type === TAG.Compound)
    .map((entry) => ({
      name: getString(entry, 'name') || '',
      ip: getString(entry, 'ip') || '',
    }))
    .filter((entry) => entry.ip);
}

async function readServers(file) {
  if (!await pathExists(file)) return { root: null, servers: [] };
  const root = parse(await fsp.readFile(file));
  return { root, servers: listServers(root) };
}

async function writeServers(file, root) {
  const tmp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, serialize(root), { mode: 0o600 });
  await fsp.rename(tmp, file);
}

/**
 * Добавляет сервер в servers.dat, если его там ещё нет.
 * Совпадением считается и адрес, и имя: у одного и того же сервера может быть
 * и домен, и IP, а два пункта «СарайMINE» в списке только мешают.
 * Возвращает { changed, added, total, matchedBy, backup }.
 */
async function ensureServer(file, { name, ip }) {
  const target = String(ip || '').trim();
  if (!target) throw new Error('Не указан адрес сервера.');
  const wantedName = String(name || target).trim();

  let root = null;
  let backup = null;

  if (await pathExists(file)) {
    try {
      root = parse(await fsp.readFile(file));
    } catch (error) {
      // Файл повреждён: сохраняем копию, чтобы ничего не потерять молча.
      backup = `${file}.bak`;
      await fsp.copyFile(file, backup).catch(() => { backup = null; });
      root = null;
    }
  }

  if (!root) root = compoundTag([]);

  let servers = getField(root, 'servers');
  if (!servers || servers.type !== TAG.List) {
    servers = listTag(TAG.Compound, []);
    setField(root, 'servers', servers);
  }

  const entries = servers.value.items
    .filter((entry) => entry && entry.type === TAG.Compound)
    .map((entry) => ({
      name: (getString(entry, 'name') || '').trim(),
      ip: normalizeAddress(getString(entry, 'ip')),
    }))
    .filter((entry) => entry.ip);
  const total = entries.length;

  const byAddress = entries.find((entry) => entry.ip === normalizeAddress(target));
  if (byAddress) {
    return { changed: false, added: false, total, matchedBy: 'address', backup };
  }

  const byName = entries.find((entry) => entry.name.toLowerCase() === wantedName.toLowerCase());
  if (byName) {
    return { changed: false, added: false, total, matchedBy: 'name', existing: byName.ip, backup };
  }

  servers.value.items.push(serverEntryTag(wantedName, target));
  await writeServers(file, root);
  return { changed: true, added: true, total: total + 1, matchedBy: null, backup };
}

module.exports = {
  TAG,
  parse,
  serialize,
  ensureServer,
  readServers,
  listServers,
  normalizeAddress,
};