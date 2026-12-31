import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR, writeJsonAtomic } from './config.js';
import * as logger from './logger.js';

export const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const META_FILE = path.join(DATA_DIR, 'uploads.json');
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 350 * 1024 * 1024; // 512MB disk minus bot/node_modules

export const ALLOWED = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp',
};

export function sanitizeFilename(name) {
  const base = path.basename(String(name || 'datei')).normalize('NFKD')
    .replace(/[^\w.\- ]+/g, '_').replace(/\s+/g, '_').replace(/^\.+/, '').slice(0, 120);
  return base || 'datei';
}
export function validateUpload(filename, size) {
  const ext = path.extname(sanitizeFilename(filename)).toLowerCase();
  if (!ALLOWED[ext]) throw new Error(`Dateityp ${ext || '(keine Endung)'} nicht erlaubt. Erlaubt: PDF, DOCX, PPTX, XLSX, TXT, MD, PNG, JPG, GIF, WEBP.`);
  if (!size) throw new Error('Datei ist leer.');
  if (size > MAX_UPLOAD_BYTES) throw new Error('Datei zu groß (max. 20 MB).');
  return ext;
}
export function loadUploads() {
  try {
    const d = JSON.parse(fs.readFileSync(META_FILE, 'utf8'));
    return Array.isArray(d?.uploads) ? d.uploads.filter(u => u && /^[a-f0-9]{32}$/.test(u.id)) : [];
  } catch (e) { if (e.code !== 'ENOENT') logger.warn(`uploads.json: ${e.message}`); return []; }
}
function saveMeta(list) { writeJsonAtomic(META_FILE, { uploads: list }); }
export function publicUpload(u) {
  return { id: u.id, name: u.name, title: u.title || '', subject: u.subject, date: u.date || '', size: u.size, uploadedAt: u.uploadedAt, url: `/files/${u.id}` };
}
export function saveUpload(buffer, { filename, subject, date = '', title = '' }) {
  const cleanSubject = String(subject || '').trim().slice(0, 60);
  if (!cleanSubject) throw new Error('Bitte Fach angeben.');
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Datum ungültig (JJJJ-MM-TT).');
  const name = sanitizeFilename(filename);
  const ext = validateUpload(name, buffer.length);
  const list = loadUploads();
  const total = list.reduce((s, u) => s + (u.size || 0), 0);
  if (total + buffer.length > MAX_TOTAL_BYTES) throw new Error('Upload-Speicher voll (max. 350 MB). Bitte alte Dateien löschen.');
  const id = crypto.randomBytes(16).toString('hex');
  fs.mkdirSync(UPLOAD_DIR, { recursive: true, mode: 0o700 });
  const stored = `${id}${ext}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, stored), buffer, { mode: 0o600 });
  const meta = { id, stored, name, title: String(title || '').trim().slice(0, 120), subject: cleanSubject, date, size: buffer.length, uploadedAt: new Date().toISOString() };
  list.unshift(meta); saveMeta(list);
  logger.info(`Upload gespeichert: ${name} (${cleanSubject}, ${buffer.length} Bytes)`);
  return publicUpload(meta);
}
export function deleteUpload(id) {
  if (!/^[a-f0-9]{32}$/.test(id)) return false;
  const list = loadUploads(); const u = list.find(x => x.id === id);
  if (!u) return false;
  try { fs.unlinkSync(path.join(UPLOAD_DIR, path.basename(u.stored))); } catch {}
  saveMeta(list.filter(x => x.id !== id)); return true;
}
export function getUpload(id) {
  if (!/^[a-f0-9]{32}$/.test(id)) return null;
  const u = loadUploads().find(x => x.id === id);
  if (!u) return null;
  const file = path.join(UPLOAD_DIR, path.basename(u.stored));
  if (!fs.existsSync(file)) return null;
  return { ...u, file, contentType: ALLOWED[path.extname(u.stored).toLowerCase()] || 'application/octet-stream' };
}
export function uploadUrl(u) {
  const base = (process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '');
  return base ? `${base}/files/${u.id}` : `/files/${u.id}`;
}
