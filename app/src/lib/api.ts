import AsyncStorage from '@react-native-async-storage/async-storage';
import { CategoryId, Incident, IncidentMessage, Zone } from '../data/types';

const DEVICE_TOKEN_KEY = 'av.device_token.v1';
/** '1' si el token guardado pertenece a una identidad verificada (Google). */
const DEVICE_VERIFIED_KEY = 'av.device_verified.v1';

// En Expo, las variables prefijadas con EXPO_PUBLIC_ están disponibles en runtime.
// Por defecto siempre apunta al backend oficial de producción en radiopatio.app.
const DEFAULT_API_URL = 'https://api.radiopatio.app';

/** Error de la API con información de veracidad: código, status y mensaje del servidor. */
export class ApiError extends Error {
  status: number;
  code?: string;

  constructor(status: number, code: string | undefined, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export function getApiBaseUrl(): string {
  const isDev = typeof __DEV__ !== 'undefined' ? __DEV__ : process.env.NODE_ENV !== 'production';
  const url = process.env.EXPO_PUBLIC_API_URL || DEFAULT_API_URL;
  // Blindaje absoluto: En builds de producción nunca jamás permitir localhost ni 127.0.0.1
  if (!isDev && (url.includes('localhost') || url.includes('127.0.0.1'))) {
    return 'https://api.radiopatio.app';
  }
  return url;
}

export async function getDeviceToken(): Promise<string | null> {
  try {
    return await AsyncStorage.getItem(DEVICE_TOKEN_KEY);
  } catch {
    return null;
  }
}

let deviceTokenRegistered = false;

export async function registerDeviceToken(baseUrl: string): Promise<string | null> {
  if (deviceTokenRegistered) return null; // ya se intentó; no reintentar en bucle
  deviceTokenRegistered = true;
  try {
    const res = await fetch(`${baseUrl}/api/devices/register`, { method: 'POST' });
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: { token?: string } };
    const token = body?.data?.token;
    if (!token) return null;
    await AsyncStorage.setItem(DEVICE_TOKEN_KEY, token);
    return token;
  } catch {
    return null;
  }
}

/** El servidor ya no reconoce este token (base de datos nueva, sal rotada…). */
const STALE_TOKEN_CODES = new Set(['DEVICE_TOKEN_REQUIRED', 'INVALID_DEVICE_TOKEN']);

async function apiFetch<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
  try {
    return await sendOnce<T>(endpoint, options);
  } catch (err) {
    // Las escrituras exigen un token emitido por el servidor. Si el guardado
    // dejó de valer, se pide uno nuevo y se reintenta UNA sola vez.
    if (err instanceof ApiError && err.status === 401 && err.code && STALE_TOKEN_CODES.has(err.code)) {
      await AsyncStorage.multiRemove([DEVICE_TOKEN_KEY, DEVICE_VERIFIED_KEY]).catch(() => {});
      deviceTokenRegistered = false;
      return sendOnce<T>(endpoint, options);
    }
    throw err;
  }
}

async function sendOnce<T>(endpoint: string, options: RequestInit): Promise<T> {
  const baseUrl = getApiBaseUrl();
  let token = await getDeviceToken();
  if (!token) {
    token = await registerDeviceToken(baseUrl);
  }

  const headers = new Headers(options.headers);
  if (options.body) {
    headers.set('Content-Type', 'application/json');
  }
  if (token) headers.set('X-Device-Token', token);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);

  let res: Response;
  try {
    res = await fetch(`${baseUrl}${endpoint}`, {
      ...options,
      headers,
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timeout);
    if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
      throw new ApiError(0, 'TIMEOUT', 'El servidor ha tardado demasiado. Comprueba tu conexión e inténtalo de nuevo.');
    }
    throw new ApiError(0, 'NETWORK_ERROR', 'No se pudo contactar con el servidor. Comprueba tu conexión e inténtalo de nuevo.');
  }
  clearTimeout(timeout);

  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string; reason?: string; message?: string };
    throw new ApiError(
      res.status,
      body.error ?? body.reason,
      body.message ?? `API error ${res.status}: ${res.statusText}`,
    );
  }

  return res.json() as Promise<T>;
}

export async function apiGetIncidents(params?: {
  timeframe?: '24h' | '72h' | 'week' | 'month' | 'all';
}): Promise<Incident[]> {
  const query = params?.timeframe ? `?timeframe=${params.timeframe}` : '';
  const res = await apiFetch<{ data: Incident[] }>(`/api/incidents${query}`);
  return res.data;
}

export async function apiCreateIncident(p: {
  category: CategoryId;
  zone: Zone;
  description: string;
  /** Base64 (con o sin el prefijo data:image/...); solo si la categoría la admite. */
  photo?: string;
}): Promise<Incident> {
  const res = await apiFetch<{ data: Incident }>('/api/incidents', {
    method: 'POST',
    body: JSON.stringify(p),
  });
  return res.data;
}

/** URL pública de la foto de un aviso (nada que firmar: es tan pública como el resto del aviso). */
export function incidentPhotoUrl(id: string): string {
  return `${getApiBaseUrl()}/api/incidents/${id}/photo`;
}

/**
 * Enlace para compartir un aviso. Vive en la landing (no en la API) porque
 * quien no tiene la app necesita una página que abra en cualquier navegador,
 * con un resumen del aviso y el enlace a la tienda. Con la app instalada,
 * hoy solo abre esa misma página: enlazar directo a la app (Android App
 * Links) exige verificar el dominio en Play Console, un paso aparte.
 */
export function incidentShareUrl(id: string): string {
  return `https://radiopatio.app/a.html?id=${id}`;
}

/** Enlace para invitar a alguien que todavía no tiene la app. */
export const APP_SHARE_URL = 'https://radiopatio.app/';

/** Valores que decide el servidor y la app necesita conocer (umbral de verificación…). */
export interface ServerConfig {
  verifiedAt: number;
  defaultTtlHours: number;
  resolvedGraceHours: number;
}

export async function apiGetConfig(): Promise<ServerConfig> {
  return (await apiFetch<{ data: ServerConfig }>('/api/config')).data;
}

/** El autor da su aviso por resuelto: desaparece en un par de horas. */
export async function apiResolveIncident(id: string): Promise<{ resolved: boolean; expiresAt: number }> {
  return (await apiFetch<{ data: { resolved: boolean; expiresAt: number } }>(`/api/incidents/${id}/resolve`, { method: 'POST' })).data;
}

/** «¿Sigue ahí?»: here = true lo amplía (si toca), false pide cerrarlo. */
export async function apiStillThere(id: string, here: boolean): Promise<{ extended: boolean; resolved: boolean; expiresAt: number }> {
  return (
    await apiFetch<{ data: { extended: boolean; resolved: boolean; expiresAt: number } }>(`/api/incidents/${id}/still-there`, {
      method: 'POST',
      body: JSON.stringify({ here }),
    })
  ).data;
}

export async function apiGetMessages(incidentId: string): Promise<IncidentMessage[]> {
  const res = await apiFetch<{ data: IncidentMessage[] }>(`/api/incidents/${incidentId}/messages`);
  return res.data;
}

export async function apiPostMessage(incidentId: string, body: string): Promise<IncidentMessage> {
  const res = await apiFetch<{ data: IncidentMessage }>(`/api/incidents/${incidentId}/messages`, {
    method: 'POST',
    body: JSON.stringify({ body }),
  });
  return res.data;
}

export async function apiConfirmIncident(id: string): Promise<{ confirmations: number }> {
  return apiFetch<{ confirmations: number }>(`/api/incidents/${id}/confirm`, {
    method: 'POST',
  });
}

export async function apiFlagIncident(id: string): Promise<{ success: boolean; hidden?: boolean }> {
  return apiFetch<{ success: boolean; hidden?: boolean }>(`/api/incidents/${id}/flag`, {
    method: 'POST',
  });
}

/** Denuncia la foto de un aviso (no el aviso): se oculta mientras la revisa un moderador. */
export async function apiFlagPhoto(id: string): Promise<{ flagged: boolean; alreadyFlagged: boolean; hidden: boolean }> {
  const res = await apiFetch<{ data: { flagged: boolean; alreadyFlagged: boolean; hidden: boolean } }>(`/api/incidents/${id}/photo/flag`, {
    method: 'POST',
  });
  return res.data;
}

export async function apiAppealIncident(id: string): Promise<{ success: boolean; status: string }> {
  return apiFetch<{ success: boolean; status: string }>(`/api/incidents/${id}/appeal`, {
    method: 'POST',
  });
}

/**
 * Derecho de supresión: el servidor borra la identidad de este dispositivo y
 * todo lo que publicó. Después se olvida el token; la próxima acción pedirá
 * uno nuevo. Sin reintento automático: un 401 significa que ya no había nada.
 */
export async function apiDeleteIdentity(): Promise<void> {
  if (await getDeviceToken()) {
    try {
      await sendOnce<unknown>('/api/devices/me', { method: 'DELETE' });
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) throw err;
    }
  }
  await AsyncStorage.multiRemove([DEVICE_TOKEN_KEY, DEVICE_VERIFIED_KEY]).catch(() => {});
  deviceTokenRegistered = false;
}

export interface StreetSuggestion {
  street: string | null;
  locality: string | null;
  /** «Calle Mayor, Málaga»; null si no se ha podido determinar. */
  label: string | null;
}

/**
 * Calle sugerida para un punto del mapa. La consulta la hace el servidor (no el
 * móvil), así el servicio externo no ve la IP ni el dispositivo del vecino.
 * Nunca lanza: sin calle (sin red, servicio caído, función apagada) devuelve
 * null y el vecino escribe la calle a mano.
 */
export async function apiReverseGeocode(lat: number, lng: number): Promise<StreetSuggestion | null> {
  try {
    const res = await apiFetch<{ data: StreetSuggestion }>('/api/geocode/reverse', {
      method: 'POST',
      body: JSON.stringify({ lat, lng }),
    });
    return res.data?.label ? res.data : null;
  } catch {
    return null;
  }
}

export async function isDeviceVerified(): Promise<boolean> {
  try {
    return (await AsyncStorage.getItem(DEVICE_VERIFIED_KEY)) === '1';
  } catch {
    return false;
  }
}

/**
 * Canjea el id_token de Google por el token de una identidad verificada.
 * El servidor solo guarda un HMAC del identificador de Google: ni email ni nombre.
 */
export async function apiGoogleLogin(idToken: string): Promise<void> {
  let res: Response;
  try {
    res = await fetch(`${getApiBaseUrl()}/api/auth/google`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken }),
    });
  } catch {
    throw new ApiError(0, 'NETWORK_ERROR', 'No se pudo contactar con el servidor. Comprueba tu conexión e inténtalo de nuevo.');
  }
  const body = (await res.json().catch(() => ({}))) as {
    data?: { token?: string };
    error?: string;
    message?: string;
  };
  const token = body.data?.token;
  if (!res.ok || !token) {
    throw new ApiError(res.status, body.error, body.message ?? 'No se pudo verificar tu cuenta de Google.');
  }
  await AsyncStorage.multiSet([
    [DEVICE_TOKEN_KEY, token],
    [DEVICE_VERIFIED_KEY, '1'],
  ]);
}

// ── Notificaciones ──────────────────────────────────────────────────────────

export type NotificationKind = 'confirmation' | 'nearby' | 'watched';

export interface InboxItem {
  id: number;
  kind: NotificationKind;
  incidentId: string | null;
  title: string;
  body: string;
  createdAt: number;
  read: boolean;
}

export interface WatchedZone {
  id: number;
  label: string;
  lat: number;
  lng: number;
}

export interface NotifySettings {
  confirmations: boolean;
  nearby: boolean;
  watched: boolean;
  messages: boolean;
  pushRegistered: boolean;
  /** Centro de la celda (~450 m) donde el servidor cree que estás; null si no la compartes. */
  area: { lat: number; lng: number } | null;
  radiusM: number;
  maxZones: number;
  zones: WatchedZone[];
}

export async function apiGetInbox(): Promise<{ unread: number; items: InboxItem[] }> {
  return (await apiFetch<{ data: { unread: number; items: InboxItem[] } }>('/api/notifications')).data;
}

export async function apiMarkNotificationsRead(ids?: number[]): Promise<void> {
  await apiFetch('/api/notifications/read', { method: 'POST', body: JSON.stringify(ids ? { ids } : {}) });
}

export async function apiGetNotifySettings(): Promise<NotifySettings> {
  return (await apiFetch<{ data: NotifySettings }>('/api/notifications/settings')).data;
}

export async function apiUpdateNotifySettings(p: {
  confirmations?: boolean;
  nearby?: boolean;
  watched?: boolean;
  messages?: boolean;
  area?: { lat: number; lng: number } | null;
}): Promise<NotifySettings> {
  return (await apiFetch<{ data: NotifySettings }>('/api/notifications/settings', { method: 'PUT', body: JSON.stringify(p) })).data;
}

export async function apiRegisterPushToken(token: string | null): Promise<void> {
  await apiFetch('/api/notifications/push', { method: 'PUT', body: JSON.stringify({ token }) });
}

export async function apiAddWatchedZone(p: { label: string; lat: number; lng: number }): Promise<WatchedZone[]> {
  return (await apiFetch<{ data: WatchedZone[] }>('/api/notifications/zones', { method: 'POST', body: JSON.stringify(p) })).data;
}

export async function apiRemoveWatchedZone(id: number): Promise<WatchedZone[]> {
  return (await apiFetch<{ data: WatchedZone[] }>(`/api/notifications/zones/${id}`, { method: 'DELETE' })).data;
}
