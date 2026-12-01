// Conexión con Firebase: cuentas (correo + contraseña) y datos en la nube.
// Estructura en Firestore:
//   users/{uid}                 → { username, email, createdAt }
//   users/{uid}/data/main       → { routines, notes }
//   users/{uid}/workouts/{id}   → un entrenamiento guardado (+ _at: cuándo cambió; _del: borrado)
//   users/{uid}/progressThumbs/{id} y progress/{id} → fotos de progreso (miniatura + grande)
//   shared/{código}             → rutina o dieta compartida { ownerUid, ownerName, routine | diet, createdAt }
//   invites/{código}            → código de gymbro { ownerUid, ownerName, createdAt }
//   chats/{uidA_uidB}           → chat entre dos gymbros { members, names, via, last, createdAt }
//   chats/{id}/messages/{id}    → mensaje { from, at, type, text | diet | routine }
//   coachCodes/{código}         → código de coach { ownerUid, ownerName, createdAt }
//   coachLinks/{uidAlumno}      → atleta vinculado a su coach { studentUid, studentName, coachUid, coachName, via, since, summary }
//   coachLinks/{uid}/edits/{id} → cambio del coach (rutina, programa, plan, dieta, objetivo); la app del atleta lo aplica y lo borra
//   coachLinks/{uid}/comments/{idEntreno} → comentario del coach sobre un entreno { text, at, by }
//   coachLinks/{uid}/checkins/{fecha}     → check-in semanal del atleta
//   plans/{uidCoach}            → plan del coach { tier, max, until, trial } (lo escribe solo el servidor, al pagar)
// Storage: videos/{uid}/{id}    → video de técnica de una serie (lo ven el dueño, su coach y los gymbros a los que se lo mandó)
import { firebaseConfig } from './firebase-config.js';
import { initializeApp } from 'https://www.gstatic.com/firebasejs/12.8.0/firebase-app.js';
import {
  getAuth, onAuthStateChanged, createUserWithEmailAndPassword, signInWithEmailAndPassword,
  sendPasswordResetEmail, signOut, updateProfile, updatePassword,
  reauthenticateWithCredential, EmailAuthProvider,
} from 'https://www.gstatic.com/firebasejs/12.8.0/firebase-auth.js';
import {
  getFirestore, doc, collection, getDoc, getDocs, setDoc, deleteDoc, onSnapshot, serverTimestamp,
  query, where, orderBy, limitToLast, updateDoc, writeBatch, Timestamp, deleteField,
} from 'https://www.gstatic.com/firebasejs/12.8.0/firebase-firestore.js';
import { getFunctions, httpsCallable } from 'https://www.gstatic.com/firebasejs/12.8.0/firebase-functions.js';
import { getStorage, ref as sref, uploadBytesResumable, getDownloadURL, deleteObject, getMetadata, updateMetadata } from 'https://www.gstatic.com/firebasejs/12.8.0/firebase-storage.js';

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);            // la sesión queda guardada en el teléfono hasta cerrar sesión
auth.languageCode = 'es';             // correos de recuperación en español
const fs = getFirestore(app);
const fns = getFunctions(app, 'us-central1');   // programa de Desdel en el servidor (Servidor/functions)
const st = getStorage(app);                      // videos de técnica

const mainRef = uid => doc(fs, 'users', uid, 'data', 'main');
const workoutsRef = uid => collection(fs, 'users', uid, 'workouts');

export function onUser(cb) {
  onAuthStateChanged(auth, u => cb(u && { uid: u.uid, email: u.email, username: u.displayName || '' }));
}

export async function register(email, password, username) {
  const { user } = await createUserWithEmailAndPassword(auth, email, password);
  await updateProfile(user, { displayName: username });
  await setDoc(doc(fs, 'users', user.uid), { username, email, createdAt: serverTimestamp() });
}

export const login = (email, password) => signInWithEmailAndPassword(auth, email, password);
export const resetPassword = email => sendPasswordResetEmail(auth, email);
export const logout = () => signOut(auth);

export async function updateUsername(uid, username) {
  await updateProfile(auth.currentUser, { displayName: username });
  await setDoc(doc(fs, 'users', uid), { username }, { merge: true });
}

// Por seguridad, Firebase pide la contraseña actual antes de cambiarla
export async function changePassword(current, next) {
  const u = auth.currentUser;
  await reauthenticateWithCredential(u, EmailAuthProvider.credential(u.email, current));
  await updatePassword(u, next);
}

// Eliminar la cuenta: primero se confirma la contraseña (si no es correcta, no pasa nada)
export async function reauth(password) {
  const u = auth.currentUser;
  await reauthenticateWithCredential(u, EmailAuthProvider.credential(u.email, password));
  await u.getIdToken(true);   // el servidor revisa que la contraseña se escribió hace poco
}
// …y después el servidor borra todos los datos y la cuenta (Servidor/functions/cuenta.js)
export async function deleteAccount() {
  await httpsCallable(fns, 'deleteAccount', { timeout: 300000 })();
  await signOut(auth).catch(() => {});
}

// Rutinas compartidas por código (si el código ya existe, las reglas lo rechazan)
export const shareRoutine = (code, data) => setDoc(doc(fs, 'shared', code), { ...data, createdAt: serverTimestamp() });
export async function getShared(code) {
  const snap = await getDoc(doc(fs, 'shared', code));
  return snap.exists() ? snap.data() : null;
}

// Cada entrenamiento guarda en _at cuándo cambió por última vez. Así, al abrir la app, solo se piden
// a la nube los que cambiaron desde la última vez (no todos), y se gastan muchas menos lecturas.
// Al borrar uno queda una marca (_del) para que los otros dispositivos también lo borren.
const atMs = t => (t && typeof t.toMillis === 'function' ? t.toMillis() : 0);
const cleanWorkout = ({ _at, _del, ...w }) => w;

export async function fetchAll(uid) {
  const [main, ws] = await Promise.all([getDoc(mainRef(uid)), getDocs(workoutsRef(uid))]);
  let wAt = 0;
  const workouts = [];
  for (const d of ws.docs) {
    const x = d.data();
    wAt = Math.max(wAt, atMs(x._at));
    if (!x._del) workouts.push(cleanWorkout(x));
  }
  return { main: main.exists() ? main.data() : null, workouts, wAt };
}

export const putMain = (uid, data) => setDoc(mainRef(uid), data);
export const putWorkout = (uid, w) => setDoc(doc(workoutsRef(uid), w.id), { ...w, _at: serverTimestamp() });
// La marca de borrado tiene forma de entrenamiento vacío para que una versión antigua de la app no se caiga
export const removeWorkout = (uid, id) => setDoc(doc(workoutsRef(uid), id),
  { id, date: new Date(0).toISOString(), routineName: '', exercises: [], _del: true, _at: serverTimestamp() });

// Avisa de cambios hechos desde otros dispositivos (ignora los propios que el servidor aún no confirma).
// since: hasta cuándo ya tenemos los entrenamientos (ms); onWorkouts(cambios, hasta cuándo llegan)
export function listen(uid, onMain, onWorkouts, since = 0) {
  const stopMain = onSnapshot(mainRef(uid), snap => {
    if (!snap.metadata.hasPendingWrites && snap.exists()) onMain(snap.data());
  }, () => {});
  const changed = query(workoutsRef(uid), where('_at', '>=', Timestamp.fromMillis(since)));
  const stopWorkouts = onSnapshot(changed, snap => {
    let maxAt = 0;
    const changes = snap.docChanges()
      .filter(c => !c.doc.metadata.hasPendingWrites)
      .map(c => {
        const x = c.doc.data();
        maxAt = Math.max(maxAt, atMs(x._at));
        return { type: c.type === 'removed' || x._del ? 'removed' : c.type, id: c.doc.id, data: cleanWorkout(x) };
      });
    if (changes.length) onWorkouts(changes, maxAt);
  }, () => {});
  return () => { stopMain(); stopWorkouts(); };
}

// ---------- Gymbros: códigos y chats 1 a 1 ----------
const ms = t => (t && typeof t.toMillis === 'function' ? t.toMillis() : typeof t === 'number' ? t : Date.now());
const chatRef = id => doc(fs, 'chats', id);

export const createInvite = (code, data) => setDoc(doc(fs, 'invites', code), { ...data, createdAt: serverTimestamp() });
export async function getInvite(code) {
  const snap = await getDoc(doc(fs, 'invites', code));
  return snap.exists() ? snap.data() : null;
}
export async function getChat(id) {
  const snap = await getDoc(chatRef(id));
  return snap.exists() ? { id, ...snap.data() } : null;
}
export const createChat = (id, data) => setDoc(chatRef(id), { ...data, createdAt: serverTimestamp() });
export const deleteChat = id => deleteDoc(chatRef(id));
export const renameInChat = (id, uid, name) => updateDoc(chatRef(id), { [`names.${uid}`]: name });

// Mensaje + resumen del último mensaje del chat, juntos
export function sendMessage(chatId, msg, preview) {
  const batch = writeBatch(fs);
  batch.set(doc(collection(fs, 'chats', chatId, 'messages')), { ...msg, at: serverTimestamp() });
  batch.update(chatRef(chatId), { last: { text: preview, from: msg.from, at: serverTimestamp() } });
  return batch.commit();
}

// Cambia el texto de un mensaje tuyo; `last` (si viene) actualiza el resumen del chat
export function editMessage(chatId, msgId, text, last) {
  const batch = writeBatch(fs);
  batch.update(doc(fs, 'chats', chatId, 'messages', msgId), { text, edited: true });
  if (last !== undefined) batch.update(chatRef(chatId), { last });
  return batch.commit();
}

// Borra un mensaje tuyo; `last` (si viene) es el nuevo resumen del chat
export function deleteMessage(chatId, msgId, last) {
  const batch = writeBatch(fs);
  batch.delete(doc(fs, 'chats', chatId, 'messages', msgId));
  if (last !== undefined) batch.update(chatRef(chatId), { last });
  return batch.commit();
}

export function listenChats(uid, cb, onError = () => {}) {
  return onSnapshot(query(collection(fs, 'chats'), where('members', 'array-contains', uid)), snap => {
    cb(snap.docs.map(d => {
      const c = d.data({ serverTimestamps: 'estimate' });
      return { ...c, id: d.id, createdAt: ms(c.createdAt), last: c.last ? { ...c.last, at: ms(c.last.at) } : null };
    }));
  }, onError);
}

export function listenMessages(chatId, cb) {
  const q = query(collection(fs, 'chats', chatId, 'messages'), orderBy('at'), limitToLast(200));
  return onSnapshot(q, snap => {
    cb(snap.docs.map(d => { const m = d.data({ serverTimestamps: 'estimate' }); return { ...m, id: d.id, at: ms(m.at) }; }));
  }, () => {});
}

// Perfil de gymbro: resumen que solo tus gymbros pueden leer
export const putProfile = (uid, data) => setDoc(doc(fs, 'profiles', uid), { ...data, updatedAt: serverTimestamp() });
export const deleteProfile = uid => deleteDoc(doc(fs, 'profiles', uid));
export async function getProfile(uid) {
  const snap = await getDoc(doc(fs, 'profiles', uid));
  return snap.exists() ? snap.data() : null;
}

// Foto de perfil (solo tú la lees aquí; tus gymbros la ven en tu perfil)
const photoRef = uid => doc(fs, 'users', uid, 'data', 'photo');
export const putPhoto = (uid, url) => setDoc(photoRef(uid), { url });
export const deletePhoto = uid => deleteDoc(photoRef(uid));
export async function getPhoto(uid) {
  const snap = await getDoc(photoRef(uid));
  return snap.exists() ? snap.data().url : null;
}

// Fotos de progreso (privadas): miniatura con fecha y pose, y la foto grande aparte
const progThumbs = uid => collection(fs, 'users', uid, 'progressThumbs');
const progFullRef = (uid, id) => doc(fs, 'users', uid, 'progress', id);
export async function listProgress(uid) {
  const snap = await getDocs(progThumbs(uid));
  return snap.docs.map(d => ({ id: d.id, ...d.data() }));
}
export async function getProgressFull(uid, id) {
  const snap = await getDoc(progFullRef(uid, id));
  return snap.exists() ? snap.data().url : null;
}
export function putProgress(uid, id, meta, thumb, full) {
  const batch = writeBatch(fs);
  batch.set(doc(progThumbs(uid), id), { ...meta, url: thumb });
  batch.set(progFullRef(uid, id), { url: full });
  return batch.commit();
}
export function deleteProgress(uid, id) {
  const batch = writeBatch(fs);
  batch.delete(doc(progThumbs(uid), id));
  batch.delete(progFullRef(uid, id));
  return batch.commit();
}

// ---------- Modo coach ----------
// El atleta crea el vínculo con el código del coach; desde ahí el coach puede leer sus datos (solo leer)
// y dejarle rutinas cambiadas en coachLinks/{atleta}/edits, que la app del atleta aplica sola.
const linkRef = uid => doc(fs, 'coachLinks', uid);
const editsRef = uid => collection(fs, 'coachLinks', uid, 'edits');
export const createCoachCode = (code, data) => setDoc(doc(fs, 'coachCodes', code), { ...data, createdAt: serverTimestamp() });
export async function getCoachCode(code) {
  const snap = await getDoc(doc(fs, 'coachCodes', code));
  return snap.exists() ? snap.data() : null;
}
export const createCoachLink = (uid, data) => setDoc(linkRef(uid), data);
export const updateCoachLink = (uid, data) => updateDoc(linkRef(uid), data);
export const deleteCoachLink = uid => deleteDoc(linkRef(uid));
// Tu propio vínculo (como atleta): null si no tienes coach
export function listenCoachLink(uid, cb) {
  return onSnapshot(linkRef(uid), snap => cb(snap.exists() ? snap.data() : null), () => cb(null));
}
// Tus atletas (como coach)
export function listenStudents(uid, cb, onError = () => {}) {
  return onSnapshot(query(collection(fs, 'coachLinks'), where('coachUid', '==', uid)),
    snap => cb(snap.docs.map(d => d.data())), onError);
}
// Plan del coach (prueba gratis, Coach, Coach Pro). until en milisegundos
export function listenPlan(uid, cb, onError = () => {}) {
  return onSnapshot(doc(fs, 'plans', uid), snap => {
    const p = snap.exists() ? snap.data() : null;
    cb(p && { tier: p.tier, max: p.max, trial: !!p.trial, until: p.until && p.until.toMillis ? p.until.toMillis() : p.until });
  }, onError);
}
// El servidor crea la prueba gratis (la primera vez) y le da a cada atleta su puesto (1, 2, 3… por orden de llegada)
export const coachSync = () => httpsCallable(fns, 'coachSync')().then(r => r.data);
// Link de pago de Mercado Pago para un plan ('coach' | 'pro') y período ('mes' | 'anual')
export const mpCheckout = (plan, period) => httpsCallable(fns, 'mpCheckout')({ plan, period }).then(r => r.data);
// Estadísticas de Desdel (solo la cuenta de Simón). probe: solo pregunta si esta cuenta puede verlas
export const adminStats = (probe = false) => httpsCallable(fns, 'adminStats')(probe ? { probe: true } : {}).then(r => r.data);
// Foto del plato (Gemini en el servidor): { image: { mime, data } , names } → { food, plato, items, left }; { report } = reportar un error
export const foodPhoto = data => httpsCallable(fns, 'foodPhoto', { timeout: 170000 })(data).then(r => r.data);
// Armar con IA: { kind, frase, lista, cambio?, previo? } → { plan, left }; Revisar mi técnica: { path, guide } → { review, left }
export const aiPlan = data => httpsCallable(fns, 'aiPlan', { timeout: 210000 })(data).then(r => r.data);
export const aiTechnique = data => httpsCallable(fns, 'aiTechnique', { timeout: 310000 })(data).then(r => r.data);
// Entrenador IA: { messages, context, hasCoach } → { text, left }
export const aiCoach = data => httpsCallable(fns, 'aiCoach', { timeout: 130000 })(data).then(r => r.data);
export const putCoachEdit = (uid, id, data) => setDoc(doc(editsRef(uid), id), data);
export const deleteCoachEdit = (uid, id) => deleteDoc(doc(editsRef(uid), id));
export async function listCoachEdits(uid) {
  const snap = await getDocs(editsRef(uid));
  return snap.docs.map(d => ({ ...d.data(), id: d.id }));
}
export function listenCoachEdits(uid, cb) {
  return onSnapshot(editsRef(uid), snap => {
    if (snap.metadata.hasPendingWrites) return;
    cb(snap.docs.map(d => ({ ...d.data(), id: d.id })));
  }, () => {});
}

// El coach baja los datos de un atleta: main completo y solo los entrenos que cambiaron desde `since` (ms)
export async function fetchMain(uid) {
  const snap = await getDoc(mainRef(uid));
  return snap.exists() ? snap.data() : null;
}
export async function fetchWorkoutsSince(uid, since = 0) {
  const snap = await getDocs(since ? query(workoutsRef(uid), where('_at', '>=', Timestamp.fromMillis(since))) : workoutsRef(uid));
  let wAt = since;
  const changes = snap.docs.map(d => {
    const x = d.data();
    wAt = Math.max(wAt, atMs(x._at));
    return { removed: !!x._del, id: d.id, data: cleanWorkout(x) };
  });
  return { changes, wAt };
}
const commentsRef = uid => collection(fs, 'coachLinks', uid, 'comments');
export const putCoachComment = (uid, wid, data) => setDoc(doc(commentsRef(uid), wid), data);
export const deleteCoachComment = (uid, wid) => deleteDoc(doc(commentsRef(uid), wid));
export async function listCoachComments(uid) {
  const snap = await getDocs(commentsRef(uid));
  return snap.docs.map(d => ({ ...d.data(), id: d.id }));
}
export function listenCoachComments(uid, cb) {
  return onSnapshot(commentsRef(uid), snap => cb(snap.docs.map(d => ({ ...d.data(), id: d.id }))), () => {});
}
const checkinsRef = uid => collection(fs, 'coachLinks', uid, 'checkins');
export const putCheckin = (uid, id, data) => setDoc(doc(checkinsRef(uid), id), data);
export async function listCheckins(uid) {
  const snap = await getDocs(query(checkinsRef(uid), orderBy('at'), limitToLast(8)));
  return snap.docs.map(d => ({ ...d.data(), id: d.id })).reverse();
}

// ---------- Videos de técnica (Storage) ----------
// viewers: ",uid1,uid2," = gymbros a los que se lo mandaste (tu coach lo ve por coachLinks). El servidor los borra a los 30 días.
export function uploadVideo(uid, id, file, onProgress) {
  const path = `videos/${uid}/${id}`;
  const type = file.type && file.type.startsWith('video/') ? file.type : 'video/mp4';
  const task = uploadBytesResumable(sref(st, path), file, { contentType: type, customMetadata: { viewers: ',' } });
  return new Promise((res, rej) => task.on('state_changed', s => onProgress && onProgress(s.totalBytes ? s.bytesTransferred / s.totalBytes : 0), rej, () => res(path)));
}
export const videoUrl = path => getDownloadURL(sref(st, path));
export const deleteVideo = path => deleteObject(sref(st, path));
export async function shareVideo(path, uid) {
  const r = sref(st, path), m = await getMetadata(r), v = (m.customMetadata || {}).viewers || ',';
  if (!v.includes(`,${uid},`)) await updateMetadata(r, { customMetadata: { viewers: `${v}${uid},` } });
}

// ---------- Notificaciones (Firebase Cloud Messaging) ----------
// push/{uid} → { tokens: { clave: { t, at, ua } }, prefs, remind, tz, done } (el servidor manda los avisos: Servidor/functions/avisos.js)
// La librería se carga solo al usarla. Los avisos los muestra sw.js (evento push).
let msgLib = null;
const messagingLib = () => msgLib || (msgLib = import('https://www.gstatic.com/firebasejs/12.8.0/firebase-messaging.js'));
export async function pushSupported() {
  if (!('Notification' in window) || !('serviceWorker' in navigator) || !('PushManager' in window)) return false;
  try { return await (await messagingLib()).isSupported(); } catch (e) { return false; }
}
// Clave de este teléfono (pide permiso antes: Notification.requestPermission)
export async function pushToken() {
  const m = await messagingLib();
  return m.getToken(m.getMessaging(app), { serviceWorkerRegistration: await navigator.serviceWorker.ready });
}
export async function pushForget() { const m = await messagingLib(); await m.deleteToken(m.getMessaging(app)); }
const pushRef = uid => doc(fs, 'push', uid);
export async function getPush(uid) { const s = await getDoc(pushRef(uid)); return s.exists() ? s.data() : null; }
// fields: los campos que se reemplazan enteros (ej. remind); el resto se mezcla
export const putPush = (uid, data, fields) => setDoc(pushRef(uid), data, fields ? { mergeFields: fields } : { merge: true });
export const dropPushToken = (uid, key) => updateDoc(pushRef(uid), { [`tokens.${key}`]: deleteField() });
export const pushTest = () => httpsCallable(fns, 'pushTest')().then(r => r.data);
