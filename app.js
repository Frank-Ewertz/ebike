"use strict";
/* =========================================================================
   eBike Werkstatt-Diagnose (Bosch Smart System / BES3) – app.js
   -------------------------------------------------------------------------
   Aufbau (Abschnitte 1–9 sind DOM-frei und werden von selftest.cjs
   unter Node getestet; alles DOM/WebUSB-abhängige folgt danach):

     1. Konstanten & Utilities
     2. Fehlercode-Klartexte (Bosch)
     3. PROTOCOL_MAP (Kommando-IDs, Byte-Offsets, Frame-Format)
     4. Checksummen-/CRC-Bibliothek (sum8, xor8, crc8, CRC16 CCITT/XMODEM/MODBUS)
     5. RingBuffer
     6. FrameAssembler (Sync-Suche, Längenprüfung, Checksummen-Prüfung)
     7. Feld-Decoder + parseBoschFrame
     8. Frame-Builder + Demo-Payloads
     9. Reverse-Engineering-Suche (Referenzwerte in Hex-Dumps)
    10. Berichtszustand (localStorage) & Rendering
    11. Live-Diagnose (decode → State → UI)
    12. Akku-Verlauf (localStorage, nach Seriennummer gruppiert)
    13. Druckbericht (@media print)
    14. Offline-A4-PDF-Generator (Vanilla JS)
    15. WebUSB-Verbindung & Sniffer
    16. RE-Assistent-UI & Protokoll-Editor-UI
    17. Tabs, Modals, Init
   ========================================================================= */

// =========================== 1. KONSTANTEN & UTILITIES =====================
const APP_VERSION = "1.4.0";
const BOSCH_VENDOR_ID = 0x108c;
// Neutraler Berichtszustand (v2): Beim ersten Öffnen zeigen alle Felder
// Platzhalter – es stehen KEINE festen Fahrzeug-, Händler- oder Statistikdaten
// im Quellcode. Ein evtl. vorhandener v1-Altbestand wird bewusst ignoriert.
const STORAGE_KEY = "ebike_diag_report_v2";
const PROTOCOL_STORAGE_KEY = "ebike_protocol_map_v1";  // PROTOCOL_MAP-Overrides
const ERROR_TEXTS_STORAGE_KEY = "ebike_error_texts_v1"; // Fehlercode-Klartext-Overrides
const HISTORY_STORAGE_KEY = "ebike_diag_history_v1";   // Akku-Verlaufsmessungen

function toHexByte(num) {
  return (num & 0xff).toString(16).padStart(2, "0").toUpperCase();
}

function bytesToHex(uint8Array) {
  if (!uint8Array) return "";
  return Array.from(uint8Array).map(toHexByte).join(" ");
}

function parseHexString(str) {
  if (!str) return null;
  const cleaned = String(str).replace(/[^0-9a-fA-F]/g, "");
  if (cleaned.length === 0 || cleaned.length % 2 !== 0) return null;
  const bytes = new Uint8Array(cleaned.length / 2);
  for (let i = 0; i < cleaned.length; i += 2) {
    bytes[i / 2] = parseInt(cleaned.substr(i, 2), 16);
  }
  return bytes;
}

function fmtDe(num, decimals = 2) {
  if (num === null || num === undefined || Number.isNaN(Number(num))) return "–";
  return Number(num).toLocaleString("de-DE", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals
  });
}

/** Zahl ohne unnötige Nachkommastellen (z. B. 21.5 statt 21.50). */
function fmtNum(v) {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return "–";
  const n = Number(v);
  if (Number.isInteger(n)) return n.toLocaleString("de-DE");
  return n.toLocaleString("de-DE", { maximumFractionDigits: 3 });
}

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

/**
 * Neutraler Platzhalter für noch nicht ausgelesene Werte:
 * fmtVal(null, "km") → "-- km", fmtVal(82, "%") → "82 %".
 */
function fmtVal(v, unit = "", decimals = 2) {
  if (v === null || v === undefined || v === "" || (typeof v === "number" && Number.isNaN(v))) {
    return unit ? `-- ${unit}` : "–";
  }
  return fmtDe(v, decimals) + (unit ? ` ${unit}` : "");
}

function nowIso() {
  return new Date().toISOString();
}

/** HTML-Escaping für dynamisch erzeugtes Markup (Print-Bericht, Tabellen). */
function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtDateTime(iso) {
  try {
    const d = new Date(iso);
    return d.toLocaleDateString("de-DE") + " " + d.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
  } catch (_) {
    return String(iso);
  }
}

// localStorage-Helfer (funktionieren auch unter Node ohne DOM nicht kaputt)
function storageGet(key) {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage.getItem(key);
  } catch (_) {
    return null;
  }
}

function storageSet(key, value) {
  try {
    if (typeof localStorage === "undefined") return false;
    localStorage.setItem(key, value);
    return true;
  } catch (_) {
    return false;
  }
}

function storageRemove(key) {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.removeItem(key);
  } catch (_) {}
}

/** "0x21" aus einer Zahl (0x21) machen – Schlüsselform der PROTOCOL_MAP.commands. */
function cmdKey(cmd) {
  return "0x" + toHexByte(cmd);
}

// ==================== 2. FEHLERCODE-KLARTEXTE (BOSCH) ======================
// WICHTIG: Inoffizielle, community-zusammengetragene Zuordnung nach
// Werkstatt-Erfahrung. Bosch publiziert die offizielle Liste nur im
// Händlerportal – bitte vor Verwendung mit der offiziellen Liste abgleichen.
// Eigene Texte können im Dialog "Protokoll & Fehlercodes bearbeiten"
// hinterlegt werden (werden in localStorage gespeichert und überlagern
// diese Defaults).
const DEFAULT_ERROR_TEXTS = {
  410: "Motor: Fehler Positions-/Drehzahlsensor",
  411: "Motor: Überstrom erkannt",
  412: "Motor: Sensorfehler",
  418: "Motor: Drehmomentsensor fehlerhaft",
  421: "Motor: Strom außerhalb des zulässigen Bereichs",
  423: "Motor: Temperatur außerhalb des zulässigen Bereichs",
  424: "Motor: Überspannung erkannt",
  425: "Motor: Unterspannung erkannt",
  500: "Kommunikation Akku ↔ Antrieb gestört",
  501: "Akku: Kommunikationsfehler",
  502: "Akku: interner Fehler (Batterie-Management-System)",
  503: "Akku: interner Fehler – Seriennummer/EEPROM nicht lesbar (Akku prüfen/tauschen)",
  504: "Akku: defekt / Kapazitätsfehler (Akku prüfen/tauschen)",
  510: "Akku: Spannung außerhalb des zulässigen Bereichs",
  511: "Akku: Unterspannung (tiefentladen)",
  519: "Akku: Laden nicht möglich",
  520: "Akku: tiefentladen / leer",
  521: "Ladegerät: Fehler",
  522: "Akku: Zellfehler",
  523: "Akku: Kommunikationsfehler",
  524: "Akku: Ladeabbruch",
  530: "Laden: Ladeabbruch – Ladegerät/Akku/Temperatur prüfen",
  540: "Akku: leer – Systemabschaltung",
  550: "Akku: Fehler – Service erforderlich",
  602: "Kabel/Stecker: Leitungsbruch zwischen Antrieb und Bedieneinheit/Akku",
  610: "Bedieneinheit: Fehler",
  620: "Licht: Beleuchtung defekt / Kabelbruch",
  630: "Display/Kabel: Verbindung gestört",
  640: "System: Fehler – Neustart/Service erforderlich",
  650: "System: Kommunikationsfehler"
};

let ERROR_TEXTS = Object.assign({}, DEFAULT_ERROR_TEXTS);

function errorText(code) {
  const key = Number(code);
  return ERROR_TEXTS[key] || "Bedeutung unbekannt – bitte offizielle Bosch-Liste prüfen";
}

// ==================== 3. PROTOCOL_MAP ======================================
// Zentrale Konfiguration des BES3-Diagnoseprotokolls.
//
//  frame  : Aufbau der Frames auf dem USB-Endpoint (RX).
//           mode "framed" : [SYNC0][SYNC1][CMD][LEN][PAYLOAD × LEN][CHKSUM]
//                           → echte Frame-Rekonstruktion über Ringpuffer,
//                             Längenprüfung und Checksummen-/CRC-Prüfung.
//           mode "raw"    : jedes empfangene USB-Paket ist ein Frame
//                           (Kompatibilität zur bisherigen 0x82/0x83-
//                           Heuristik; Offsets beziehen sich auf das
//                           GESAMTE Paket inkl. Kommandobyte).
//  commands : Kommando-IDs mit Byte-Offsets im PAYLOAD (framed) bzw.
//           im Gesamtpaket (raw) plus TX-Bytes für die Abfrage.
//
//  ⚠ Die Standard-Offsets sind Startpunkte/Workshop-Hypothesen – das
//    echte BES3-Protokoll ist nicht öffentlich dokumentiert. Kalibriere
//    die Offsets mit dem integrierten RE-Assistenten ("Hex-Dump analysieren")
//    und speichere die Map über "Protokoll & Fehlercodes bearbeiten".
const DEFAULT_PROTOCOL_MAP = {
  frame: {
    mode: "framed",          // "framed" | "raw"
    syncBytes: [0x02, 0x41], // Sync-Präfix am Frame-Anfang
    cmdOffset: 2,            // Offset des Kommando-Bytes im Frame
    lenOffset: 3,            // Offset des Längenfelds
    lenSize: 1,              // 1, 2 oder 4 Byte (Little-Endian)
    lenUnit: "payload",      // "payload" = LEN zählt Payload | "frame" = LEN zählt Gesamtlänge
    lenBias: 0,              // Korrektur: tatsächliche Payload = LEN − lenBias
    maxFrame: 512,           // Obergrenze gegen Mülldaten
    checksum: "sum8",        // none|sum8|sum8inv|xor8|crc8|crc16ccitt|crc16xmodem|crc16modbus
    checksumStart: "cmd"     // Prüfsumme ab "sync" (Byte 0) oder "cmd" (cmdOffset)
  },
  commands: {
    "0x11": {
      name: "HANDSHAKE",
      label: "System-Handshake",
      endian: "le",
      tx: [0x01, 0x00, 0x02, 0x00],
      fields: {}
    },
    "0x21": {
      name: "BATTERY_INFO",
      label: "Akku: Diagnosedaten",
      endian: "le",
      tx: [0x02, 0x01, 0x02, 0x00],
      fields: {
        soh:      { off: 0,  type: "u8",  scale: 1,    unit: "%",  label: "State of Health (SoH)" },
        soc:      { off: 1,  type: "u8",  scale: 1,    unit: "%",  label: "Ladezustand (SoC)" },
        remainWh: { off: 2,  type: "u16", scale: 0.1,  unit: "Wh", label: "Verbleibende Kapazität" },
        designWh: { off: 4,  type: "u16", scale: 0.1,  unit: "Wh", label: "Design-Kapazität" },
        cycles:   { off: 6,  type: "u16", scale: 1,    unit: "",  label: "Ladezyklen" },
        voltage:  { off: 8,  type: "u16", scale: 0.01, unit: "V",  label: "Gesamtspannung" },
        temp:     { off: 10, type: "i16", scale: 0.1,  unit: "°C", label: "Temperatur" }
      }
    },
    "0x22": {
      name: "BATTERY_CELLS",
      label: "Akku: Einzelzellspannungen",
      endian: "le",
      tx: [0x02, 0x02, 0x02, 0x00],
      fields: {
        cellCount: { off: 0, type: "u8", scale: 1, unit: "", label: "Zellanzahl" },
        cells:     { kind: "cells", countOff: 0, off: 1, type: "u16", scale: 0.001, unit: "V", label: "Zellspannungen" }
      }
    },
    "0x23": {
      name: "BATTERY_SERIAL",
      label: "Akku: Seriennummer",
      endian: "le",
      tx: [0x02, 0x03, 0x02, 0x00],
      fields: {
        serial: { kind: "string", lenOff: 0, off: 1, encoding: "ascii", label: "Akku-Seriennummer" }
      }
    },
    "0x31": {
      name: "DRIVE_STATS",
      label: "Antrieb: Statistiken",
      endian: "le",
      tx: [0x03, 0x01, 0x02, 0x00],
      fields: {
        totalKm:   { off: 0, type: "u32", scale: 0.001, unit: "km", label: "Gesamtstrecke (Rohwert in m)" },
        rideMin:   { off: 4, type: "u32", scale: 1, unit: "min", label: "Fahrzeit (gesamt)" },
        assistMin: { off: 8, type: "u32", scale: 1, unit: "min", label: "Fahrzeit mit Unterstützung" }
      }
    },
    "0x32": {
      name: "DRIVE_CONFIG",
      label: "Antrieb: Konfiguration",
      endian: "le",
      tx: [0x03, 0x02, 0x02, 0x00],
      fields: {
        wheelMm:  { off: 0, type: "u16", scale: 1, unit: "mm", label: "Eingestellter Radumfang" },
        profiles: {
          kind: "profile", off: 2, count: 4, type: "u8", scale: 1, unit: "%",
          names: ["ECO", "TOUR", "eMTB", "TURBO"], label: "Unterstützungsstufen-Profil"
        },
        maxSpeedKmh: { off: 6, type: "u8", scale: 1, unit: "km/h", label: "Max. Unterstützungsgeschwindigkeit" }
      }
    },
    "0x33": {
      name: "SYSTEM_VERSION",
      label: "System: Versionen",
      endian: "le",
      tx: [0x03, 0x03, 0x02, 0x00],
      fields: {
        fw: { kind: "version", off: 0, count: 3, label: "Firmware-Version" },
        hw: { kind: "version", off: 3, count: 2, label: "Hardware-Version" }
      }
    },
    "0x34": {
      name: "ERROR_LOG",
      label: "System: Fehlerspeicher",
      endian: "le",
      tx: [0x03, 0x04, 0x02, 0x00],
      fields: {
        codes: {
          kind: "errorlist", countOff: 0, count2Off: 1, off: 2, type: "u16",
          label: "Fehlercodes (aktiv + historisch)"
        }
      }
    },
    "0x35": {
      name: "MODE_STATS",
      label: "Statistik je Unterstützungsmodus",
      endian: "le",
      tx: [0x03, 0x05, 0x02, 0x00],
      fields: {
        distByMode: {
          kind: "profile", off: 0, count: 6, type: "u32", scale: 0.001, unit: "km",
          names: ["OFF", "ECO", "TOUR+", "eMTB", "TURBO", "ANDERE"], label: "Distanz je Modus"
        },
        energyByMode: {
          kind: "profile", off: 24, count: 6, type: "u32", scale: 0.01, unit: "Wh",
          names: ["OFF", "ECO", "TOUR+", "eMTB", "TURBO", "ANDERE"], label: "Energie je Modus"
        },
        driveEnergyWh:    { off: 48, type: "u32", scale: 0.01, unit: "Wh",  label: "Energieverbrauch Antriebseinheit" },
        nonDriveEnergyWh: { off: 52, type: "u32", scale: 0.01, unit: "Wh",  label: "Energieverbrauch Nebenverbraucher" },
        activeMin:        { off: 56, type: "u32", scale: 1,    unit: "min", label: "Betriebszeit mit Unterstützung" },
        totalMin:         { off: 60, type: "u32", scale: 1,    unit: "min", label: "Gesamtbetriebszeit" },
        since:            { kind: "timestamp", off: 64, type: "u32", label: "Statistik-Startzeitpunkt" }
      }
    },
    "0x36": {
      name: "BIKE_INFO",
      label: "Fahrzeugidentifikation",
      endian: "le",
      tx: [0x03, 0x06, 0x02, 0x00],
      fields: {
        identity: {
          kind: "strlist", off: 0,
          keys: ["brand", "model", "productLine", "ebikeId", "batteryLockNumber"],
          label: "Fahrzeugdaten"
        }
      }
    },
    // ---- Raw-/Legacy-Modus: Offsets beziehen sich auf das GESAMTE RX-Paket ----
    "0x82": {
      name: "BATTERY_INFO_RAW",
      label: "Akku-Diagnose (Raw-Legacy)",
      raw: true,
      endian: "le",
      fields: {
        soh:     { off: 2, type: "u8",  scale: 1,    unit: "%", label: "State of Health (SoH)" },
        cycles:  { off: 7, type: "u16", scale: 1,    unit: "",  label: "Ladezyklen" },
        voltage: { off: 9, type: "u16", scale: 0.01, unit: "V", label: "Gesamtspannung" }
      }
    },
    "0x83": {
      name: "DRIVE_STATS_RAW",
      label: "Antriebsstatistik (Raw-Legacy)",
      raw: true,
      endian: "le",
      fields: {
        totalKm: { off: 2, type: "u32", scale: 0.001, unit: "km", label: "Gesamtstrecke (Rohwert in m)" }
      }
    }
  }
};

let PROTOCOL_MAP = normalizeProtocolMap(null);

/** Gespeicherte Overrides in die Default-Map mischen (robust gegen alte Formate). */
function normalizeProtocolMap(raw) {
  const base = JSON.parse(JSON.stringify(DEFAULT_PROTOCOL_MAP));
  if (!raw || typeof raw !== "object") return base;
  try {
    if (raw.frame && typeof raw.frame === "object") {
      base.frame = Object.assign(base.frame, raw.frame);
    }
    if (raw.commands && typeof raw.commands === "object") {
      for (const [key, cmd] of Object.entries(raw.commands)) {
        if (cmd && typeof cmd === "object" && key !== "__proto__") {
          base.commands[key] = cmd; // komplette Kommandodefinition ersetzen
        }
      }
    }
  } catch (_) {
    return base;
  }
  return base;
}

// ==================== 4. CHECKSUMMEN / CRC-BIBLIOTHEK ======================
// Standard-Prüfwerte für den String "123456789" (in selftest.cjs verifiziert):
//   sum8 = 0x?  · crc8 = 0xF4 · crc16ccitt = 0x29B1 · crc16xmodem = 0x31C3 · crc16modbus = 0x4B37

function crc8Msb(bytes, poly = 0x07, init = 0x00) {
  let crc = init;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i] & 0xff;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 0x80 ? ((crc << 1) ^ poly) & 0xff : (crc << 1) & 0xff;
    }
  }
  return crc & 0xff;
}

function crc16Msb(bytes, poly = 0x1021, init = 0xffff) {
  let crc = init;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= (bytes[i] & 0xff) << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 0x8000 ? (crc << 1) ^ poly : crc << 1;
      crc &= 0xffff;
    }
  }
  return crc & 0xffff;
}

function crc16Lsb(bytes, poly = 0xa001, init = 0xffff) {
  let crc = init;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i] & 0xff;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 1 ? (crc >>> 1) ^ poly : crc >>> 1;
    }
  }
  return crc & 0xffff;
}

/** Prüfsumme über das übergebene Byte-Array berechnen (0 bei "none"). */
function checksumValue(algo, bytes) {
  if (!bytes) bytes = new Uint8Array(0);
  switch (algo) {
    case "none":
      return 0;
    case "sum8": {
      let sum = 0;
      for (let i = 0; i < bytes.length; i++) sum = (sum + bytes[i]) & 0xff;
      return sum;
    }
    case "sum8inv": {
      let sum = 0;
      for (let i = 0; i < bytes.length; i++) sum = (sum + bytes[i]) & 0xff;
      return (0x100 - sum) & 0xff;
    }
    case "xor8": {
      let x = 0;
      for (let i = 0; i < bytes.length; i++) x ^= bytes[i];
      return x;
    }
    case "crc8":
      return crc8Msb(bytes, 0x07, 0x00);
    case "crc16ccitt":
      return crc16Msb(bytes, 0x1021, 0xffff); // CRC-16/CCITT-FALSE
    case "crc16xmodem":
      return crc16Msb(bytes, 0x1021, 0x0000); // CRC-16/XMODEM
    case "crc16modbus":
      return crc16Lsb(bytes, 0xa001, 0xffff); // CRC-16/MODBUS
    default:
      return 0;
  }
}

/** Länge der Prüfsumme in Bytes (0 = keine). */
function checksumSize(algo) {
  switch (algo) {
    case "none":
      return 0;
    case "sum8":
    case "sum8inv":
    case "xor8":
    case "crc8":
      return 1;
    default:
      return 2; // alle crc16-Varianten
  }
}

// ==================== 5. RINGBUFFER ========================================
/** Byte-Ringpuffer mit Drop-Oldest-Overflow (für den Empfangspfad). */
class RingBuffer {
  constructor(capacity = 4096) {
    this.capacity = capacity;
    this.buf = new Uint8Array(capacity);
    this.start = 0;
    this.count = 0;
    this.overflow = 0; // verworfene älteste Bytes bei Overflow
  }

  get size() {
    return this.count;
  }

  write(bytes) {
    if (!bytes) return;
    for (let i = 0; i < bytes.length; i++) {
      if (this.count >= this.capacity) {
        // ältestes Byte opfern statt ganze Pakete zu verlieren
        this.start = (this.start + 1) % this.capacity;
        this.count--;
        this.overflow++;
      }
      const end = (this.start + this.count) % this.capacity;
      this.buf[end] = bytes[i];
      this.count++;
    }
  }

  peek(n) {
    const c = Math.min(n, this.count);
    const out = new Uint8Array(c);
    for (let i = 0; i < c; i++) {
      out[i] = this.buf[(this.start + i) % this.capacity];
    }
    return out;
  }

  skip(n) {
    const c = Math.min(n, this.count);
    this.start = (this.start + c) % this.capacity;
    this.count -= c;
  }

  read(n) {
    const out = this.peek(n);
    this.skip(out.length);
    return out;
  }

  clear() {
    this.start = 0;
    this.count = 0;
    this.overflow = 0;
  }
}

// ==================== 6. FRAMEASSEMBLER ====================================
/**
 * Rekonstruiert BES3-Frames aus ankommenden USB-Paket-Fragmenten.
 *
 * framed: [SYNC...][CMD][LEN...][PAYLOAD × LEN][CHKSUM]
 *   - sucht Sync-Sequenz, verwirft Müll-Bytes dazwischen (wird protokolliert)
 *   - prüft Längenfeld gegen maxFrame (Resynchronisation bei Unsinn)
 *   - prüft Checksumme/CRC und liefert crcOk mit
 * raw:    jedes USB-Paket = 1 Frame (Legacy-Modus, cmd = Byte 0,
 *         Payload = GESAMTES Paket, damit die Legacy-Offsets stimmen).
 */
class FrameAssembler {
  constructor(cfg) {
    this.cfg = Object.assign({}, cfg || {});
    this.buf = new RingBuffer(4096);
    this.dropped = { count: 0, bytes: new Uint8Array(0) };
    this.reset();
  }

  reset() {
    this.buf.clear();
    this.dropped = { count: 0, bytes: new Uint8Array(0) };
  }

  /** Verworfene Bytes abholen (für Sniffer-Log) – setzt den Zähler zurück. */
  takeDropped() {
    const d = this.dropped;
    this.dropped = { count: 0, bytes: new Uint8Array(0) };
    return d;
  }

  _recordDropped(n) {
    if (n <= 0) return;
    const snapshot = this.buf.peek(Math.min(n, 32));
    this.dropped = { count: this.dropped.count + n, bytes: snapshot };
  }

  _readLenField(header) {
    const lenSize = this.cfg.lenSize || 1;
    const off = this.cfg.lenOffset;
    if (lenSize === 1) return header[off];
    if (lenSize === 2) return header[off] | (header[off + 1] << 8);
    return (header[off] | (header[off + 1] << 8) | (header[off + 2] << 16)) + header[off + 3] * 0x1000000;
  }

  _makeRawFrame(chunk) {
    const cmd = chunk[0];
    return {
      cmd,
      cmdHex: cmdKey(cmd),
      payload: chunk, // GESAMTES Paket (Legacy-Offsets!)
      raw: chunk,
      crcOk: true,
      crcCalc: null,
      crcGot: null,
      headerLen: 0,
      payloadLen: chunk.length
    };
  }

  /** Neue Bytes einspeisen → Liste vollständiger Frames. */
  feed(bytes) {
    if (!bytes || bytes.length === 0) return [];
    if (this.cfg.mode === "raw") {
      this.buf.clear();
      return [this._makeRawFrame(bytes)];
    }

    this.buf.write(bytes);
    const frames = [];
    const sync = Array.isArray(this.cfg.syncBytes) ? this.cfg.syncBytes : [];
    const syncLen = sync.length;
    const headerLen = (this.cfg.lenOffset || 0) + (this.cfg.lenSize || 1);
    const csSize = checksumSize(this.cfg.checksum);

    for (;;) {
      if (this.buf.size === 0) break;

      // ---- 1) Sync-Sequenz an den Kopf bringen ----
      if (syncLen > 0) {
        let synced = false;
        while (this.buf.size >= syncLen) {
          const head = this.buf.peek(syncLen);
          let atHead = true;
          for (let i = 0; i < syncLen; i++) {
            if (head[i] !== sync[i]) { atHead = false; break; }
          }
          if (atHead) { synced = true; break; }

          // Sync irgendwo später im Fenster suchen
          const window = this.buf.peek(Math.min(this.buf.size, this.cfg.maxFrame || 512));
          let found = -1;
          for (let i = 1; i + syncLen <= window.length; i++) {
            let m = true;
            for (let j = 0; j < syncLen; j++) {
              if (window[i + j] !== sync[j]) { m = false; break; }
            }
            if (m) { found = i; break; }
          }
          if (found > 0) {
            this.buf.skip(found);
            this._recordDropped(found);
          } else {
            // kein vollständiges Sync mehr im Rest → bis auf syncLen−1 verwerfen
            const drop = Math.max(0, window.length - (syncLen - 1));
            if (drop > 0) {
              this._recordDropped(drop);
              this.buf.skip(drop);
            }
            break;
          }
        }
        if (!synced || this.buf.size < syncLen) break;
      }

      // ---- 2) Header vollständig? ----
      if (this.buf.size < headerLen) break;
      const header = this.buf.peek(headerLen);
      const cmd = header[this.cfg.cmdOffset != null ? this.cfg.cmdOffset : syncLen];
      const lenVal = this._readLenField(header);
      let payloadLen =
        this.cfg.lenUnit === "frame"
          ? lenVal - headerLen - csSize
          : lenVal - (this.cfg.lenBias || 0);

      // ---- 3) Längenprüfung (Resync bei Unsinn) ----
      if (payloadLen < 0 || payloadLen > (this.cfg.maxFrame || 512)) {
        this._recordDropped(1);
        this.buf.skip(1);
        continue;
      }

      // ---- 4) Auf vollständigen Frame warten ----
      const totalLen = headerLen + payloadLen + csSize;
      if (this.buf.size < totalLen) break;
      const raw = this.buf.read(totalLen);
      const payload = raw.subarray(headerLen, headerLen + payloadLen);

      // ---- 5) Checksumme/CRC prüfen ----
      let crcOk = true;
      let crcCalc = null;
      let crcGot = null;
      if (csSize > 0) {
        const startOff = this.cfg.checksumStart === "sync" ? 0 : this.cfg.cmdOffset || 0;
        crcCalc = checksumValue(this.cfg.checksum, raw.subarray(startOff, headerLen + payloadLen));
        crcGot = csSize === 1 ? raw[totalLen - 1] : raw[totalLen - 2] | (raw[totalLen - 1] << 8);
        crcOk = crcCalc === crcGot;
      }

      frames.push({
        cmd,
        cmdHex: cmdKey(cmd),
        payload,
        raw,
        crcOk,
        crcCalc,
        crcGot,
        headerLen,
        payloadLen
      });
    }
    return frames;
  }
}

// Globaler Assembler für den Live-Empfang (wird bei Protokollwechsel neu gebaut)
let assembler = new FrameAssembler(PROTOCOL_MAP.frame);

// ==================== 7. FELD-DECODER & parseBoschFrame ====================

/** Integer aus einem Uint8Array lesen (Little-/Big-Endian). null bei Out-of-Range. */
function decodeInt(buf, off, type, endian) {
  const little = endian !== "be";
  const size = type === "u8" || type === "i8" ? 1 : type === "u16" || type === "i16" ? 2 : 4;
  if (!buf || off < 0 || off + size > buf.length) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  switch (type) {
    case "u8": return buf[off];
    case "i8": return dv.getInt8(off);
    case "u16": return dv.getUint16(off, little);
    case "i16": return dv.getInt16(off, little);
    case "u32": return dv.getUint32(off, little);
    case "i32": return dv.getInt32(off, little);
    default: return null;
  }
}

function intTypeSize(type) {
  return type === "u8" || type === "i8" ? 1 : type === "u16" || type === "i16" ? 2 : 4;
}

function displayValueText(value, unit) {
  const txt = typeof value === "number" ? fmtNum(value) : String(value);
  return unit ? `${txt} ${unit}` : txt;
}

/**
 * Dekodiert ein Feld laut Spec in values/display.
 * Unterstützte kinds: (numerisch = Default), "string", "cells", "profile",
 * "version", "errorlist".
 */
function decodeField(fkey, f, payload, endian, values, display) {
  const kind = f.kind || "num";
  const type = f.type || "u8";
  const scale = f.scale != null ? f.scale : 1;
  const unit = f.unit || "";
  const label = f.label || fkey;

  if (kind === "num") {
    const raw = decodeInt(payload, f.off, type, endian);
    if (raw === null) return;
    const value = raw * scale;
    values[fkey] = value;
    display.push({
      key: fkey,
      label,
      value,
      valueText: displayValueText(value, unit),
      unit,
      off: f.off,
      enc: `${type}${endian === "be" ? " be" : ""}`
    });
    return;
  }

  if (kind === "string") {
    const len = f.lenOff != null ? decodeInt(payload, f.lenOff, "u8", "le") : null;
    if (len == null) return;
    const start = f.off != null ? f.off : (f.lenOff != null ? f.lenOff + 1 : 0);
    const strLen = Math.min(len, payload.length - start);
    if (strLen <= 0) return;
    let s = "";
    for (let i = 0; i < strLen; i++) {
      const c = payload[start + i];
      s += c >= 0x20 && c <= 0x7e ? String.fromCharCode(c) : ".";
    }
    values[fkey] = s;
    display.push({ key: fkey, label, value: s, valueText: s, unit: "", off: start, enc: "ascii" });
    return;
  }

  if (kind === "cells") {
    const n = decodeInt(payload, f.countOff, "u8", "le");
    if (n == null || n <= 0) return;
    const size = intTypeSize(type);
    const cells = [];
    for (let i = 0; i < n; i++) {
      const raw = decodeInt(payload, f.off + i * size, type, endian);
      if (raw === null) break;
      cells.push(raw * scale);
    }
    values.cellCount = cells.length;
    values.cells = cells;
    display.push({
      key: fkey,
      label,
      value: cells,
      valueText: `${cells.length} Zellen`,
      unit,
      off: f.off,
      enc: `${type}[]${endian === "be" ? " be" : ""}`
    });
    return;
  }

  if (kind === "profile") {
    const names = f.names || [];
    const size = intTypeSize(type);
    const profiles = {};
    for (let i = 0; i < (f.count || names.length); i++) {
      const raw = decodeInt(payload, f.off + i * size, type, endian);
      if (raw === null) break;
      profiles[names[i] || `STUFE${i + 1}`] = raw * scale;
    }
    values[fkey] = profiles;
    for (const [name, v] of Object.entries(profiles)) {
      display.push({ key: fkey + "." + name, label: `${label} · ${name}`, value: v, valueText: displayValueText(v, unit), unit, off: f.off, enc: type });
    }
    return;
  }

  if (kind === "version") {
    const parts = [];
    for (let i = 0; i < (f.count || 3); i++) {
      const raw = decodeInt(payload, f.off + i, "u8", "le");
      if (raw === null) break;
      parts.push(raw);
    }
    if (!parts.length) return;
    const v = parts.join(".");
    values[fkey] = v;
    display.push({ key: fkey, label, value: v, valueText: `v${v}`, unit: "", off: f.off, enc: "u8[]" });
    return;
  }

  if (kind === "timestamp") {
    const raw = decodeInt(payload, f.off, type, endian);
    if (raw === null) return;
    const d = new Date(raw * 1000);
    if (Number.isNaN(d.getTime())) return;
    values[fkey] = d.toISOString();
    display.push({ key: fkey, label, value: values[fkey], valueText: fmtDateTime(values[fkey]), unit: "", off: f.off, enc: `${type} unix` });
    return;
  }

  if (kind === "strlist") {
    // Sequenz längenpräfixierter ASCII-Strings (u8 Länge + Zeichen)
    const keys = f.keys || [];
    let p = f.off || 0;
    for (const k of keys) {
      if (p >= payload.length) break;
      const len = payload[p];
      p += 1;
      let s = "";
      for (let i = 0; i < len && p + i < payload.length; i++) {
        const c = payload[p + i];
        s += c >= 0x20 && c <= 0x7e ? String.fromCharCode(c) : ".";
      }
      values[k] = s.trim();
      display.push({ key: k, label: `${label} · ${k}`, value: s, valueText: s || "–", unit: "", off: p - 1, enc: "ascii" });
      p += len;
    }
    return;
  }

  if (kind === "errorlist") {
    const activeN = decodeInt(payload, f.countOff, "u8", "le");
    const histN = decodeInt(payload, f.count2Off, "u8", "le");
    if (activeN == null || histN == null) return;
    const size = intTypeSize(type);
    const readCodes = (startIdx, count) => {
      const out = [];
      for (let i = 0; i < count; i++) {
        const raw = decodeInt(payload, f.off + (startIdx + i) * size, type, endian);
        if (raw === null) break;
        out.push(raw);
      }
      return out;
    };
    // Codes liegen hintereinander: erst activeN aktive, dann histN historische
    values.activeErrors = readCodes(0, activeN);
    values.historicErrors = readCodes(activeN, histN);
    display.push({ key: fkey, label, value: values, valueText: `${activeN} aktiv · ${histN} historisch`, unit: "", off: f.off, enc: type });
    return;
  }
}

/**
 * parseBoschFrame – dekodiert einen rekonstruierten Frame anhand der
 * PROTOCOL_MAP. Rückgabe (strukturiert, für UI, Bericht und Verlauf):
 *   { cmd, cmdHex, name, label, known, crcOk, crcCalc, crcGot,
 *     values, display[], cells, errors, profiles, rawHex, payloadHex, ... }
 */
function parseBoschFrame(frame, map) {
  const useMap = map || PROTOCOL_MAP;
  const spec = useMap.commands && useMap.commands[cmdKey(frame.cmd)];
  const base = {
    cmd: frame.cmd,
    cmdHex: frame.cmdHex || cmdKey(frame.cmd),
    known: !!spec,
    crcOk: frame.crcOk !== false,
    crcCalc: frame.crcCalc,
    crcGot: frame.crcGot,
    rawHex: bytesToHex(frame.raw),
    payloadHex: bytesToHex(frame.payload),
    frameLen: frame.raw ? frame.raw.length : 0,
    payloadLen: frame.payload ? frame.payload.length : 0,
    values: {},
    display: [],
    cells: null,
    errors: null,
    profiles: null
  };

  if (!spec) {
    base.name = "UNKNOWN";
    base.label = "Unbekanntes Kommando";
    base.display.push({
      key: "raw",
      label: `Unbekannt (${base.cmdHex}) – Rohdaten`,
      value: base.payloadHex,
      valueText: base.payloadHex,
      unit: "",
      off: 0,
      enc: "hex"
    });
    return base;
  }

  base.name = spec.name;
  base.label = spec.label || spec.name;
  const endian = spec.endian === "be" ? "be" : "le";

  for (const [fkey, f] of Object.entries(spec.fields || {})) {
    if (!f || typeof f !== "object") continue;
    try {
      decodeField(fkey, f, frame.payload, endian, base.values, base.display);
    } catch (_) {
      /* Feld überspringen (Payload kürzer als Offset) */
    }
  }

  if (Array.isArray(base.values.cells)) base.cells = base.values.cells;
  if (base.values.activeErrors || base.values.historicErrors) {
    base.errors = {
      active: (base.values.activeErrors || []).map((code) => ({ code, text: errorText(code) })),
      historic: (base.values.historicErrors || []).map((code) => ({ code, text: errorText(code) }))
    };
  }
  if (base.values.profiles) base.profiles = base.values.profiles;

  return base;
}

// ==================== 8. FRAME-BUILDER & DEMO-PAYLOADS =====================

/** Frame nach Frame-Konfiguration aufbauen (inkl. korrekter Prüfsumme). */
function buildFrame(cmd, payload, cfg) {
  const f = cfg || PROTOCOL_MAP.frame;
  const sync = Array.isArray(f.syncBytes) ? f.syncBytes : [];
  const lenSize = f.lenSize || 1;
  const headerLen = (f.lenOffset || 0) + lenSize;
  const csSize = checksumSize(f.checksum);

  const payloadLen = payload ? payload.length : 0;
  const out = new Uint8Array(headerLen + payloadLen + csSize);

  // Sync-Bytes an den Anfang (Annahme: Sync belegt die Bytes vor cmdOffset)
  for (let i = 0; i < sync.length && i < out.length; i++) out[i] = sync[i];
  // Kommando-Byte
  const cmdOff = f.cmdOffset != null ? f.cmdOffset : sync.length;
  if (cmdOff < out.length) out[cmdOff] = cmd & 0xff;
  // Längenfeld (Little-Endian)
  const lenVal = f.lenUnit === "frame" ? headerLen + payloadLen + csSize : payloadLen + (f.lenBias || 0);
  const lenOff = f.lenOffset != null ? f.lenOffset : sync.length + 1;
  if (lenSize >= 1 && lenOff < out.length) out[lenOff] = lenVal & 0xff;
  if (lenSize >= 2 && lenOff + 1 < out.length) out[lenOff + 1] = (lenVal >> 8) & 0xff;
  if (lenSize >= 4) {
    if (lenOff + 2 < out.length) out[lenOff + 2] = (lenVal >> 16) & 0xff;
    if (lenOff + 3 < out.length) out[lenOff + 3] = Math.floor(lenVal / 0x1000000) & 0xff;
  }
  // Payload
  if (payload) out.set(payload, headerLen);
  // Prüfsumme über [startOff .. headerLen+payloadLen)
  if (csSize > 0) {
    const startOff = f.checksumStart === "sync" ? 0 : cmdOff;
    const csum = checksumValue(f.checksum, out.subarray(startOff, headerLen + payloadLen));
    if (csSize === 1) {
      out[headerLen + payloadLen] = csum & 0xff;
    } else {
      out[headerLen + payloadLen] = csum & 0xff;
      out[headerLen + payloadLen + 1] = (csum >> 8) & 0xff;
    }
  }
  return out;
}

/**
 * Demo-Payloads für alle framed-Kommandos.
 *   randomize = false → feste, reproduzierbare Testwerte (Basis für selftest.cjs)
 *   randomize = true  → generische Zufallswerte für „Demo-Daten simulieren“
 */
function buildDemoPayloads(randomize = false) {
  const u16 = (v) => new Uint8Array([v & 0xff, (v >> 8) & 0xff]);
  const i16 = (v) => u16(v < 0 ? v + 0x10000 : v);
  const u32 = (v) => new Uint8Array([v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, Math.floor(v / 0x1000000) & 0xff]);
  const concat = (...parts) => {
    const total = parts.reduce((a, p) => a + p.length, 0);
    const out = new Uint8Array(total);
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  };
  const rnd = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;
  const str = (s) => new Uint8Array([s.length, ...Array.from(s).map((c) => c.charCodeAt(0))]);

  // ---- Generische Testwerte (deterministisch oder zufällig) ----
  const designWh = randomize ? [475, 500, 625, 750][rnd(0, 3)] : 500;
  const soh = randomize ? rnd(78, 100) : 89;
  const soc = randomize ? rnd(25, 95) : 82;
  const remainWh = randomize ? Math.round(designWh * (soh / 100) * (soc / 100)) : 460;
  const cycles = randomize ? rnd(3, 950) : 48;
  const voltage = randomize ? rnd(3450, 4200) : 3672; // Zenti-Volt
  const temp = randomize ? rnd(50, 350) : 215;        // Zehntel-°C
  const cells = randomize
    ? Array.from({ length: 10 }, () => Math.round(voltage / 10) + rnd(-12, 12))
    : [3672, 3671, 3673, 3672, 3670, 3674, 3672, 3671, 3673, 3672];
  const serial = randomize ? `DEMO-${rnd(100000, 999999)}` : "BY21C4471100A";
  const totalKmM = randomize ? rnd(150, 9999) * 1000 : 2840000;
  const rideMin = randomize ? rnd(600, 30000) : 1080;
  const assistMin = randomize ? Math.max(60, Math.round(rideMin * 0.3)) : 120;
  const wheelMm = randomize ? [2200, 2250, 2300, 2350][rnd(0, 3)] : 2250;
  const profiles = randomize ? [rnd(40, 60), rnd(90, 120), rnd(120, 180), rnd(200, 340)] : [55, 115, 170, 250];
  const maxSpeed = 25; // Pedelec-Klasse
  const fw = randomize ? [1, rnd(0, 9), rnd(0, 9)] : [1, 9, 4];
  const hw = randomize ? [rnd(1, 4), rnd(0, 9)] : [3, 1];
  const errPool = [410, 423, 500, 503, 504, 530, 531, 602, 620, 640];
  const activeCodes = randomize ? Array.from({ length: rnd(0, 2) }, () => errPool[rnd(0, errPool.length - 1)]) : [503];
  const histCodes = randomize ? Array.from({ length: rnd(0, 4) }, () => errPool[rnd(0, errPool.length - 1)]) : [530, 602, 423];

  // Modus-Statistik: 6 × Distanz (m), 6 × Energie (cWh), Bilanzen, Zeiten, Start
  const modeNames = ["OFF", "ECO", "TOUR+", "eMTB", "TURBO", "ANDERE"];
  let distByModeM;
  let energyByModeWh;
  let driveEnergyWh;
  let nonDriveEnergyWh;
  let sinceUnix;
  if (randomize) {
    const weights = modeNames.map(() => rnd(1, 40));
    const wSum = weights.reduce((a, x) => a + x, 0);
    distByModeM = weights.map((w) => Math.floor((totalKmM * w) / wSum));
    energyByModeWh = distByModeM.map((m) => Math.round((m / 1000) * rnd(30, 70) / 10) * 10);
    driveEnergyWh = energyByModeWh.reduce((a, x) => a + x, 0);
    nonDriveEnergyWh = Math.round((driveEnergyWh * rnd(2, 20)) / 100);
    sinceUnix = Math.floor(Date.now() / 1000) - rnd(200, 1500) * 86400;
  } else {
    distByModeM = [52800, 11600, 8600, 1200000, 1567000, 0];
    energyByModeWh = [0, 40, 40, 5700, 16000, 0];
    driveEnergyWh = 21000;
    nonDriveEnergyWh = 800;
    sinceUnix = Math.floor(new Date(Date.UTC(2023, 2, 15, 12, 56, 0)).getTime() / 1000);
  }

  return {
    // SoH, SoC, Rest-/Designkapazität, Zyklen, Spannung, Temperatur
    "0x21": concat(
      new Uint8Array([soh, soc]),
      u16(Math.round(remainWh * 10)),
      u16(Math.round(designWh * 10)),
      u16(cycles),
      u16(voltage),
      i16(temp)
    ),
    // Zellspannungen
    "0x22": concat(new Uint8Array([cells.length]), ...cells.map(u16)),
    // Seriennummer: Länge + ASCII
    "0x23": str(serial),
    // Gesamtstrecke (m), Fahrzeit, unterstützte Fahrzeit (min)
    "0x31": concat(u32(totalKmM), u32(rideMin), u32(assistMin)),
    // Radumfang, Stufenprofil, max. Unterstützungsgeschwindigkeit
    "0x32": concat(u16(wheelMm), new Uint8Array(profiles), new Uint8Array([maxSpeed])),
    // FW/HW
    "0x33": new Uint8Array([...fw, ...hw]),
    // Fehlerspeicher: Anzahl aktiv/historisch + u16-Codes
    "0x34": concat(
      new Uint8Array([activeCodes.length, histCodes.length]),
      ...activeCodes.map(u16),
      ...histCodes.map(u16)
    ),
    // Modus-Statistik (Distanz m, Energie cWh, Bilanzen, Zeiten, Startzeit)
    "0x35": concat(
      ...distByModeM.map(u32),
      ...energyByModeWh.map((wh) => u32(Math.round(wh * 100))),
      u32(Math.round(driveEnergyWh * 100)),
      u32(Math.round(nonDriveEnergyWh * 100)),
      u32(assistMin),
      u32(rideMin),
      u32(sinceUnix)
    ),
    // Fahrzeugidentifikation: 5 längenpräfixierte ASCII-Strings
    "0x36": concat(
      str("GENERIC"),
      str("Demo Model"),
      str("Demo Line"),
      str(randomize ? `DEMO-${rnd(100000, 999999)}` : "DEMO-ID-0001"),
      str(randomize ? `LOCK-${rnd(100000, 999999)}` : "LOCK-000001")
    )
  };
}

// ==================== 9. REVERSE-ENGINEERING-SUCHE =========================
// Sucht Referenzwerte (z. B. "82 %, 48 Zyklen, 2.840 km") in aufgezeichneten
// TX/RX-Hex-Logs und schlägt Byte-Offsets + Kodierung vor.

const RE_TYPES = [
  { t: "u8", size: 1, signed: false, max: 0xff },
  { t: "i8", size: 1, signed: true, max: 0x7f, min: -0x80 },
  { t: "u16", size: 2, signed: false, max: 0xffff },
  { t: "i16", size: 2, signed: true, max: 0x7fff, min: -0x8000 },
  { t: "u32", size: 4, signed: false, max: 0xffffffff },
  { t: "i32", size: 4, signed: true, max: 0x7fffffff, min: -0x80000000 }
];
const RE_SCALES = [1000, 100, 10, 1, 0.1, 0.01, 0.001];

/**
 * Referenzwerte aus Benutzereingabe parsen.
 * Versteht "82, 48, 2.840 km, 625,5" – Tausenderpunkte (2.840 → 2840) und
 * Dezimal-Komma ohne Leerzeichen (625,5 → 625.5).
 */
function parseReferenceValues(text) {
  if (!text) return [];
  let t = String(text);
  // Deutsche Tausenderpunkte entfernen (2.840 → 2840), nur bei Muster ZZZ.ZZZ
  for (let i = 0; i < 3; i++) {
    t = t.replace(/(\d{1,3})\.(\d{3})(?=\D|$)/g, "$1$2");
  }
  // Komma gefolgt von Leerzeichen/Ende = Trenner; Komma ohne Leerzeichen = Dezimal
  const tokens = t.split(/,(?=[\s])|;|\n/);
  const out = [];
  for (const tok of tokens) {
    const m = String(tok).trim().match(/-?\d+(?:[.,]\d+)?/);
    if (!m) continue;
    const v = Number(m[0].replace(",", "."));
    if (Number.isFinite(v)) out.push(v);
  }
  return out;
}

/**
 * Eingabe (Hex-Text oder JSON-Session) in "Blobs" (Zeilen/Pakete) zerlegen.
 * Unterstützt: plain Hex-Zeilen mit TX/RX-Markern, Hex-Blöcke sowie JSON wie
 * den Session-Export dieses Tools ({usbLog:[{direction,hex}]}).
 */
function collectHexBlobs(input) {
  const blobs = [];
  let source = "text";
  const trimmed = String(input || "").trim();
  if (!trimmed) return { blobs, source, frames: [] };

  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const data = JSON.parse(trimmed);
      const list = Array.isArray(data) ? data
        : Array.isArray(data.usbLog) ? data.usbLog
        : Array.isArray(data.events) ? data.events
        : Array.isArray(data.sessionLog) ? data.sessionLog
        : Array.isArray(data.log) ? data.log
        : [];
      for (const e of list) {
        if (!e || typeof e !== "object") continue;
        const hex = typeof e.hex === "string" ? e.hex : (typeof e.data === "string" ? e.data : null);
        if (!hex) continue;
        const bytes = parseHexString(hex);
        if (!bytes || bytes.length === 0) continue;
        const dirRaw = String(e.direction || e.dir || "RX").toUpperCase();
        const dir = dirRaw.includes("T") || dirRaw.includes("OUT") ? "TX" : "RX";
        blobs.push({ dir, bytes, line: blobs.length + 1 });
      }
      if (blobs.length > 0) {
        source = "json";
        return { blobs, source, frames: [] };
      }
    } catch (_) {
      /* kein JSON → als Text weiterparsen */
    }
  }

  const lines = trimmed.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    let dir = "RX";
    if (/->|→|\btx\b|\bout\b/i.test(line)) dir = "TX";
    else if (/(<-|←)|\brx\b|\bin\b/i.test(line)) dir = "RX";
    const runs = line.match(/(?:[0-9a-fA-F]{2}[\s,;:.\-]*){2,}/g) || [];
    for (const run of runs) {
      // Zeitstempel wie "12:34:56" nicht als Hex-Blob missdeuten
      if (/^\d{2}[:.]\d{2}[:.]\d{2}$/.test(run.trim())) continue;
      const bytes = parseHexString(run);
      if (bytes && bytes.length >= 2) {
        blobs.push({ dir, bytes, line: i + 1 });
      }
    }
  }
  return { blobs, source, frames: [] };
}

/** ASCII-Kandidaten (Seriennummern etc.) in RX-Blobs finden. */
function findAsciiStrings(targets, minLen = 6) {
  const out = [];
  for (const tgt of targets) {
    const bytes = tgt.bytes;
    let run = "";
    let start = -1;
    for (let i = 0; i <= bytes.length; i++) {
      const c = i < bytes.length ? bytes[i] : -1;
      if (c >= 0x20 && c <= 0x7e) {
        if (start < 0) start = i;
        run += String.fromCharCode(c);
      } else {
        if (run.length >= minLen) out.push({ text: run, off: start, label: tgt.label });
        run = "";
        start = -1;
      }
    }
  }
  return out;
}

/**
 * RE-Hauptsuche: findet alle Treffer der Referenzwerte in RX-Frames/-Blobs.
 * opts: { includeTx, includeSigned, tolerance, maxHits, map }
 * Rückgabe: { frames, blobs, source, hits, strings, searchMode }
 */
function runReferenceSearch(input, refs, opts) {
  const options = opts || {};
  const includeTx = !!options.includeTx;
  const includeSigned = !!options.includeSigned;
  const tol = Math.abs(Number(options.tolerance) || 0);
  const maxHits = options.maxHits || 500;
  const useMap = options.map || PROTOCOL_MAP;

  const collected = collectHexBlobs(input);
  const blobs = collected.blobs;
  const frames = [];

  // RX-Stream im Framed-Modus zu Frames reassemblieren
  if (useMap.frame && useMap.frame.mode !== "raw") {
    const asm = new FrameAssembler(useMap.frame);
    for (const b of blobs) {
      if (b.dir !== "RX") continue;
      frames.push(...asm.feed(b.bytes));
    }
  }

  // Suchziele: Frames (Payload-Offsets) oder sonst die RX-Zeilen
  const targets = [];
  let searchMode;
  if (frames.length > 0) {
    searchMode = "frames";
    frames.forEach((f, i) => {
      targets.push({
        label: `Frame #${i + 1}`,
        cmdHex: f.cmdHex,
        bytes: f.payload,
        headerLen: f.headerLen
      });
    });
  } else {
    searchMode = "blobs";
  }
  for (const b of blobs) {
    if (b.dir === "RX" && searchMode === "frames") continue; // bereits als Frames durchsucht
    if (b.dir === "TX" && !includeTx) continue;
    if (b.dir === "RX" || includeTx) {
      targets.push({ label: `${b.dir}-Zeile ${b.line}`, cmdHex: null, bytes: b.bytes, headerLen: 0 });
    }
  }

  const hits = [];
  const seen = new Set();
  let truncated = false;

  outer:
  for (const ref of refs) {
    for (const scale of RE_SCALES) {
      const target = ref / scale;
      const targetR = Math.round(target);
      // relativer Epsilon (robust gegen Float-Division, z. B. 2840/0.001)
      if (Math.abs(target - targetR) > Math.abs(target) * 1e-9 + 1e-9) continue; // nicht ganzzahlig skalierbar
      for (const tgt of targets) {
        const buf = tgt.bytes;
        for (const ty of RE_TYPES) {
          if (ty.signed && !includeSigned) continue;
          if (!ty.signed && targetR < 0) continue;
          if (targetR > ty.max || targetR < (ty.min || 0)) continue;
          const endianness = ty.size === 1 ? ["le"] : ["le", "be"];
          for (const endian of endianness) {
            for (let off = 0; off + ty.size <= buf.length; off++) {
              const v = decodeInt(buf, off, ty.t, endian);
              if (v === null) continue;
              if (Math.abs(v - targetR) <= tol) {
                const dedupe = `${ref}|${tgt.label}|${off}|${ty.t}|${endian}|${scale}`;
                if (seen.has(dedupe)) continue;
                seen.add(dedupe);
                hits.push({
                  ref,
                  scale,
                  target: targetR,
                  value: targetR * scale,
                  delta: targetR * scale - ref,
                  type: ty.t,
                  endian,
                  off,
                  absOff: (tgt.headerLen || 0) + off,
                  label: tgt.label,
                  cmdHex: tgt.cmdHex,
                  isFrame: searchMode === "frames",
                  rawHex: bytesToHex(buf.subarray(off, off + ty.size))
                });
                if (hits.length >= maxHits) { truncated = true; break outer; }
              }
            }
          }
        }
      }
    }
  }

  const strings = findAsciiStrings(
    frames.length > 0 ? frames.map((f, i) => ({ label: `Frame #${i + 1}`, bytes: f.payload })) : blobs.filter((b) => b.dir === "RX")
  );

  return {
    blobs,
    frames,
    source: collected.source,
    searchMode,
    hits,
    strings,
    truncated
  };
}

// ============ 10. BERICHTSZUSTAND (localStorage) & RENDERING ===============

const MODE_META = [
  { key: "OFF", label: "OFF", color: "#64748b" },
  { key: "ECO", label: "ECO", color: "#22c55e" },
  { key: "TOUR+", label: "TOUR+", color: "#38bdf8" },
  { key: "eMTB", label: "eMTB", color: "#a855f7" },
  { key: "TURBO", label: "TURBO", color: "#f97316" },
  { key: "ANDERE", label: "ANDERE", color: "#94a3b8" }
];

/**
 * Neutraler Berichts-Grundzustand: KEINE festen Fahrzeug-, Händler- oder
 * Statistikdaten – alle Werte sind null/leer, bis sie per WebUSB ausgelesen
 * (oder per „Demo-Daten simulieren“ / Editier-Dialog erfasst) wurden.
 * Die Struktur dient ausschließlich als Datenmodell fürs Dashboard/PDF.
 */
function getDefaultReport() {
  return {
    overview: {
      totalDistanceKm: null,
      serviceIntervalKm: null,
      batterySocPercent: null,
      batterySohPercent: null,
      chargeCycles: null,
      voltageV: null,
      softwareVersion: "",
      generalStatus: "",
      errorSummary: ""
    },
    bike: {
      brand: "",
      model: "",
      productLine: "",
      ebikeId: "",
      batteryLockNumber: "",
      maxSupportSpeed: null
    },
    dealer: {
      name: "",
      street: "",
      zipCity: "",
      dealerNumber: "",
      phone: "",
      email: "",
      website: ""
    },
    notes: "",
    statistics: {
      since: null,
      totalDistanceKm: null,
      distanceByModeKm: null,
      modeEnergyKwh: null,
      energyByModeKwh: null,
      avgConsumptionWhKm: null,
      avgConsumptionByModeWhKm: null,
      driveEnergyKwh: null,
      nonDriveEnergyKwh: null,
      totalEnergyKwh: null,
      activeHours: null,
      totalHours: null
    },
    meta: {
      createdDate: null,
      toolVersion: `eBike-Diagnose-Tool v${APP_VERSION} · WebUSB/BES3`
    }
  };
}

function loadReportState() {
  try {
    const raw = storageGet(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      // robust gegen alte/teilweise Speicherstände (nulls bleiben null)
      const def = getDefaultReport();
      return Object.assign(def, parsed, {
        overview: Object.assign(def.overview, parsed.overview || {}),
        bike: Object.assign(def.bike, parsed.bike || {}),
        dealer: Object.assign(def.dealer, parsed.dealer || {}),
        statistics: Object.assign({}, def.statistics, parsed.statistics || {}),
        meta: Object.assign(def.meta, parsed.meta || {})
      });
    }
  } catch (_) {}
  return getDefaultReport();
}

function saveReportState() {
  try {
    storageSet(STORAGE_KEY, JSON.stringify(appState.report));
  } catch (_) {}
}

// ---------------- App-State (Report + USB + Live-Diagnose) -----------------
const appState = {
  report: loadReportState(),
  usb: {
    device: null,
    interfaceNumber: null,
    endpointIn: null,
    endpointOut: null,
    packetSizeIn: 64,
    isReading: false,
    sessionLog: []
  }
};

// ==================== 11. LIVE-DIAGNOSE (STATE → UI) =======================

const diagState = {
  battery: {
    soh: null, soc: null, remainWh: null, designWh: null, designAh: null,
    fullChargeWh: null,
    cycles: null, voltage: null, temp: null, deliveredWh: null,
    serial: null, sw: null, hw: null, part: null, product: null,
    capacityAh: null,
    cells: null, cellCount: null
  },
  system: {
    totalKm: null, rideMin: null, assistMin: null,
    wheelMm: null, profiles: null, fw: null, hw: null, serial: null
  },
  service: { thresholdKm: null, remainingKm: null },
  errors: { active: [], warnings: [], infos: [], historic: [] },
  frameCount: 0,
  crcErrors: 0,
  lastFrame: null,
  lastUpdate: null
};
appState.diag = diagState;
appState.bes3 = null; // letzte echte BES3-Auslesung (roh, für JSON-Export)

/**
 * Dekodierte Werte in den Live-State und (wo sinnvoll) in den Bericht
 * übernehmen – including Kompatibilität zum Raw-/Legacy-Modus (0x82/0x83).
 */
function applyDecodedFrame(dec) {
  const b = diagState.battery;
  const s = diagState.system;
  const r = appState.report;
  const st = r.statistics;
  let touchedReport = false;
  const v = dec.values || {};

  if (v.soh != null) { b.soh = v.soh; r.overview.batterySohPercent = Math.round(v.soh); touchedReport = true; }
  if (v.soc != null) { b.soc = v.soc; r.overview.batterySocPercent = Math.round(v.soc); touchedReport = true; }
  if (v.remainWh != null) b.remainWh = v.remainWh;
  if (v.designWh != null) b.designWh = v.designWh;
  if (v.cycles != null) { b.cycles = Math.round(v.cycles); r.overview.chargeCycles = Math.round(v.cycles); touchedReport = true; }
  if (v.voltage != null) { b.voltage = v.voltage; r.overview.voltageV = fmtDe(v.voltage, 2); touchedReport = true; }
  if (v.temp != null) b.temp = v.temp;
  if (v.serial) { b.serial = v.serial; }
  if (v.cellCount != null) b.cellCount = v.cellCount;
  if (Array.isArray(v.cells)) b.cells = v.cells;

  if (v.totalKm != null) {
    s.totalKm = Math.round(v.totalKm * 100) / 100;
    r.overview.totalDistanceKm = s.totalKm;
    st.totalDistanceKm = s.totalKm;
    touchedReport = true;
  }
  if (v.rideMin != null) { s.rideMin = v.rideMin; st.totalHours = Math.round(v.rideMin / 6) / 10; touchedReport = true; }
  if (v.assistMin != null) { s.assistMin = v.assistMin; st.activeHours = Math.round(v.assistMin / 6) / 10; touchedReport = true; }
  if (v.wheelMm != null) s.wheelMm = Math.round(v.wheelMm);
  if (v.profiles) s.profiles = v.profiles;
  if (v.fw) s.fw = v.fw;
  if (v.hw) s.hw = v.hw;
  // Software-Hinweis automatisch ergänzen, solange kein manueller Text existiert
  if ((v.fw || v.hw) && !r.overview.softwareVersion) {
    r.overview.softwareVersion = `FW v${v.fw || "?"} / HW v${v.hw || "?"}`;
    touchedReport = true;
  }

  // ---- Fahrzeugidentifikation (0x36) & max. Unterstützung (0x32) ----
  if (v.brand) { r.bike.brand = v.brand; touchedReport = true; }
  if (v.model) { r.bike.model = v.model; touchedReport = true; }
  if (v.productLine) { r.bike.productLine = v.productLine; touchedReport = true; }
  if (v.ebikeId) { r.bike.ebikeId = v.ebikeId; touchedReport = true; }
  if (v.batteryLockNumber) { r.bike.batteryLockNumber = v.batteryLockNumber; touchedReport = true; }
  if (v.maxSpeedKmh != null) { r.bike.maxSupportSpeed = Math.round(v.maxSpeedKmh); touchedReport = true; }

  // ---- Statistiken je Unterstützungsmodus (0x35) ----
  if (v.distByMode) {
    st.distanceByModeKm = {};
    let sumKm = 0;
    for (const m of MODE_META) {
      const km = Math.round((Number(v.distByMode[m.key]) || 0) * 100) / 100;
      st.distanceByModeKm[m.key] = km;
      sumKm += km;
    }
    if (sumKm > 0) {
      st.totalDistanceKm = Math.round(sumKm * 100) / 100;
      r.overview.totalDistanceKm = st.totalDistanceKm;
    }
    touchedReport = true;
  }
  if (v.energyByMode) {
    st.energyByModeKwh = {};
    let sumWh = 0;
    for (const m of MODE_META) {
      const wh = Number(v.energyByMode[m.key]) || 0;
      st.energyByModeKwh[m.key] = Math.round(wh / 10) / 100; // Wh → kWh
      sumWh += wh;
    }
    st.modeEnergyKwh = Math.round(sumWh / 10) / 100;
    touchedReport = true;
  }
  if (v.distByMode && v.energyByMode) {
    st.avgConsumptionByModeWhKm = {};
    for (const m of MODE_META) {
      const d = Number(v.distByMode[m.key]) || 0;
      const e = Number(v.energyByMode[m.key]) || 0;
      st.avgConsumptionByModeWhKm[m.key] = d > 0 ? Math.round((e / d) * 100) / 100 : 0;
    }
  }
  if (v.driveEnergyWh != null) { st.driveEnergyKwh = Math.round(v.driveEnergyWh / 10) / 100; touchedReport = true; }
  if (v.nonDriveEnergyWh != null) { st.nonDriveEnergyKwh = Math.round(v.nonDriveEnergyWh / 10) / 100; touchedReport = true; }
  if (st.driveEnergyKwh != null) {
    st.totalEnergyKwh = st.nonDriveEnergyKwh != null
      ? Math.round((st.driveEnergyKwh + st.nonDriveEnergyKwh) * 100) / 100
      : st.driveEnergyKwh; // Fallback: Gesamtwert mind. mit Antriebsenergie füllen
  }
  if (st.driveEnergyKwh != null && st.totalDistanceKm > 0) {
    st.avgConsumptionWhKm = Math.round(((st.driveEnergyKwh * 1000) / st.totalDistanceKm) * 100) / 100;
  }
  if (v.activeMin != null) { st.activeHours = Math.round(v.activeMin / 6) / 10; touchedReport = true; }
  if (v.totalMin != null) { st.totalHours = Math.round(v.totalMin / 6) / 10; touchedReport = true; }
  if (v.since) { st.since = fmtDateTime(v.since); touchedReport = true; }

  if (dec.errors) {
    diagState.errors = dec.errors;
    r.overview.errorSummary =
      `${dec.errors.active.length} aktiv · ${dec.errors.historic.length} historisch`;
    r.overview.generalStatus = dec.errors.active.length > 0
      ? `Störung: ${dec.errors.active.map((e) => e.code).join(", ")}`
      : "Alles in Ordnung";
    touchedReport = true;
  }

  diagState.lastUpdate = new Date();
  // DOM-Teil nur im Browser (unter Node läuft applyDecodedFrame in selftest.cjs)
  if (typeof document !== "undefined") {
    if (touchedReport) {
      saveReportState();
      renderAll();
    }
    renderDiag();
    maybeAutoSaveHistory();
  }
}

/** Live-Diagnose-Zustand auf neutralen Grundzustand zurücksetzen (DOM-frei). */
function resetDiagState() {
  const b = diagState.battery;
  const s = diagState.system;
  b.soh = b.soc = b.remainWh = b.designWh = b.designAh = b.fullChargeWh = null;
  b.cycles = b.voltage = b.temp = b.serial = b.cells = b.cellCount = null;
  b.deliveredWh = b.sw = b.hw = b.part = b.product = null;
  b.capacityAh = null;
  s.totalKm = s.rideMin = s.assistMin = s.wheelMm = null;
  s.profiles = s.fw = s.hw = s.serial = null;
  diagState.service = { thresholdKm: null, remainingKm: null };
  diagState.errors = { active: [], warnings: [], infos: [], historic: [] };
  diagState.frameCount = 0;
  diagState.crcErrors = 0;
  diagState.lastFrame = null;
  diagState.lastUpdate = null;
  appState.bes3 = null;
}

/**
 * „Zurücksetzen“: Bericht UND Live-Diagnose vollständig leeren
 * (neutrale Platzhalter). Der Akku-Verlauf (localStorage) bleibt erhalten
 * und hat eigene Lösch-Funktionen im Verlaufs-Tab.
 */
function resetAllData() {
  appState.report = getDefaultReport();
  saveReportState();
  resetDiagState();
  renderAll();
  renderDiag();
  appendLog("SYS", "Zurückgesetzt: Bericht und Diagnosedaten sind wieder im neutralen Grundzustand (Verlauf bleibt erhalten).");
}

// ---- Rendering des Berichts-Dashboards (neutrale Platzhalter bei null) ----

function renderAll() {
  const r = appState.report;
  const ov = r.overview;
  const bk = r.bike;
  const st = r.statistics;
  const b = diagState.battery;
  const hasData = diagState.lastUpdate != null;

  // Header
  document.getElementById("hdrTitle").textContent = bk.brand ? `eBike-Bericht · ${bk.brand}` : "eBike-Werkstattbericht";
  document.getElementById("hdrSubtitle").textContent =
    [bk.productLine, bk.ebikeId ? `ID ${bk.ebikeId}` : null].filter(Boolean).join(" · ") ||
    "Werte per WebUSB auslesen";

  // Tab 1: Übersicht
  document.getElementById("lblReportMeta").textContent = hasData
    ? `Stand: ${diagState.lastUpdate.toLocaleDateString("de-DE")} ${diagState.lastUpdate.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" })}`
    : "Stand: – (noch nicht ausgelesen)";
  document.getElementById("ovTotalDistance").textContent = fmtVal(ov.totalDistanceKm, "km");
  document.getElementById("ovOperatingTime").textContent =
    `Gesamtbetriebszeit: ${fmtVal(st.totalHours, "h", 0)} (${fmtVal(st.activeHours, "h", 0)} mit Unterstützung)`;
  const svc = diagState.service;
  document.getElementById("ovServiceInterval").textContent =
    svc && svc.thresholdKm != null && svc.remainingKm != null && svc.remainingKm <= 0 && svc.thresholdKm > 0
      ? `0 km (Schwelle: ${fmtVal(svc.thresholdKm, "km", 0)})`
      : fmtVal(ov.serviceIntervalKm, "km", 0);
  document.getElementById("ovBatterySoc").textContent = ov.batterySocPercent != null ? `${Math.round(ov.batterySocPercent)} %` : "-- %";
  document.getElementById("ovBatteryBar").style.width =
    `${clamp(Number(ov.batterySocPercent) || 0, 0, 100)}%`;

  const sohBadge = document.getElementById("ovSohBadge");
  sohBadge.textContent = ov.batterySohPercent != null ? `SoH: ${ov.batterySohPercent} %` : "SoH: -- %";

  document.getElementById("ovCapacity").textContent =
    b.remainWh != null || b.fullChargeWh != null || b.designWh != null || b.designAh != null
      ? `Kapazität: ${b.remainWh != null ? fmtNum(b.remainWh) : "--"} / ${b.fullChargeWh != null ? fmtNum(b.fullChargeWh) : "--"} Wh` +
        (b.designWh != null || b.designAh != null
          ? ` (Design: ${b.designWh != null ? fmtNum(b.designWh) : "--"} Wh${b.designAh != null ? " · " + fmtNum(b.designAh) + " Ah" : ""})`
          : "")
      : "Kapazität: – (per USB-C auslesen)";

  const extraParts = [];
  if (ov.chargeCycles != null) extraParts.push(`${fmtNum(ov.chargeCycles)} Ladezyklen`);
  if (ov.voltageV) extraParts.push(`${ov.voltageV} V`);
  document.getElementById("ovBatteryExtra").textContent =
    extraParts.length > 0
      ? `Ausgelesen: ${extraParts.join(" · ")}`
      : "Ladezyklen & Spannung per USB-C auslesen";

  document.getElementById("ovSoftware").textContent = ov.softwareVersion || "–";
  document.getElementById("ovGeneralState").textContent = ov.generalStatus || "–";
  const errA = diagState.errors.active.length;
  const errW = (diagState.errors.warnings || []).length;
  const errI = (diagState.errors.infos || []).length;
  const errH = diagState.errors.historic.length;
  const errCount = errA + errW + errI + errH;
  document.getElementById("ovErrors").textContent = errCount > 0
    ? [errA ? errA + " aktiv" : null, errW ? errW + " Warn." : null, errI ? errI + " Info" : null, errH ? errH + " historisch" : null].filter(Boolean).join(" · ")
    : hasData ? "Fehlerspeicher leer" : "–";

  const errBadge = document.getElementById("ovErrorBadge");
  if (errA > 0) {
    errBadge.className = "badge-err";
    errBadge.textContent = "Fehler";
  } else if (errW > 0) {
    errBadge.className = "badge-info";
    errBadge.textContent = "Warnung";
  } else if (errI > 0) {
    errBadge.className = "badge-info";
    errBadge.textContent = "Info";
  } else if (hasData) {
    errBadge.className = "badge-ok";
    errBadge.textContent = "Frei";
  } else {
    errBadge.className = "badge-info";
    errBadge.textContent = "–";
  }

  // Tab 2: Statistiken
  document.getElementById("stSince").textContent = st.since ? `seit: ${st.since}` : "seit: –";
  document.getElementById("stTotalDist").textContent = fmtVal(st.totalDistanceKm, "km");
  document.getElementById("stModeEnergy").textContent = fmtVal(st.modeEnergyKwh, "kWh");
  document.getElementById("stAvgConsumption").textContent = fmtVal(st.avgConsumptionWhKm, "Wh/km");

  renderStackedBar("barDist", st.distanceByModeKm);
  renderModeGrid("gridDist", st.distanceByModeKm, "km", 2);
  renderStackedBar("barEnergy", st.energyByModeKwh);
  renderModeGrid("gridEnergy", st.energyByModeKwh, "kWh", 2);
  renderModeGrid("gridAvg", st.avgConsumptionByModeWhKm, "Wh/km", 2);

  document.getElementById("stDriveEnergy").textContent = fmtVal(st.driveEnergyKwh, "kWh");
  document.getElementById("stOtherEnergy").textContent =
    `Ohne Antriebseinheit (Licht/System): ${st.nonDriveEnergyKwh != null ? fmtVal(st.nonDriveEnergyKwh, "kWh") : "–"}`;
  document.getElementById("stTotalEnergy").textContent = fmtVal(st.totalEnergyKwh, "kWh");
  document.getElementById("stActiveHours").textContent = fmtVal(st.activeHours, "h", 0);
  document.getElementById("stTotalHours").textContent = fmtVal(st.totalHours, "h", 0);

  // Tab 3: eBike & Systemdaten + Werkstatt/Notizen
  document.getElementById("bkBrandModel").textContent = [bk.brand, bk.model].filter(Boolean).join(" ") || "–";
  document.getElementById("bkProductLine").textContent = `Produktlinie: ${bk.productLine || "–"}`;
  document.getElementById("bkId").textContent = bk.ebikeId || "–";
  document.getElementById("bkLock").textContent = `Akkuschlossnummer: ${bk.batteryLockNumber || "–"}`;
  document.getElementById("bkMaxSpeed").textContent = bk.maxSupportSpeed != null ? `${bk.maxSupportSpeed} km/h` : "–";
  document.getElementById("bkDiagTool").textContent = hasData ? fmtDateTime(diagState.lastUpdate.toISOString()) : "–";
  document.getElementById("bkDiagVersion").textContent = r.meta.toolVersion;

  // Werkstatt-/Notiz-Eingabefelder (persistiert in report.dealer / report.notes)
  setInputVal("inpWsName", r.dealer.name);
  setInputVal("inpWsStreet", r.dealer.street);
  setInputVal("inpWsCity", r.dealer.zipCity);
  setInputVal("inpWsNumber", r.dealer.dealerNumber);
  setInputVal("inpWsPhone", r.dealer.phone);
  setInputVal("inpWsEmail", r.dealer.email);
  setInputVal("inpNotes", r.notes);
}

/** Wert eines Eingabefelds setzen (null → leerer String). */
function setInputVal(id, v) {
  const el = document.getElementById(id);
  if (el) el.value = v == null ? "" : String(v);
}

function renderStackedBar(containerId, valuesMap) {
  const container = document.getElementById(containerId);
  if (!container) return;
  container.innerHTML = "";
  if (!valuesMap || typeof valuesMap !== "object") return; // noch nicht ausgelesen
  const total = MODE_META.reduce((acc, m) => acc + (Number(valuesMap[m.key]) || 0), 0);
  if (total <= 0) return;

  MODE_META.forEach((m) => {
    const val = Number(valuesMap[m.key]) || 0;
    if (val <= 0) return;
    const pct = (val / total) * 100;
    const seg = document.createElement("div");
    seg.className = "stacked-seg";
    seg.style.width = `${pct}%`;
    seg.style.background = m.color;
    seg.title = `${m.label}: ${fmtDe(val, 2)}`;
    container.appendChild(seg);
  });
}

function renderModeGrid(containerId, valuesMap, unit, decimals) {
  const container = document.getElementById(containerId);
  if (!container) return;
  container.innerHTML = "";

  MODE_META.forEach((m) => {
    // null/undefined = noch nicht ausgelesen → "–"; 0 = echter Messwert → "0"
    const raw = valuesMap ? valuesMap[m.key] : null;
    const has = raw !== null && raw !== undefined && !Number.isNaN(Number(raw));
    const formatted = !has
      ? "–"
      : Number(raw) === 0
      ? "0"
      : `${fmtDe(raw, decimals)} ${unit}`;

    const item = document.createElement("div");
    item.className = "mode-item";
    item.innerHTML = `
      <div class="mode-name">
        <span class="mode-swatch" style="background:${m.color}"></span>
        <span>${m.label}</span>
      </div>
      <div class="mode-val">${formatted}</div>
    `;
    container.appendChild(item);
  });
}

// ---- Rendering des Diagnose-Tabs (Live-Werte) ----

function renderDiag() {
  const b = diagState.battery;
  const s = diagState.system;

  setVal("dgSoh", b.soh != null ? `${fmtNum(b.soh)} %` : "–");
  setVal("dgSoc", b.soc != null ? `${fmtNum(b.soc)} %` : "–");
  setVal("dgRemain", b.remainWh != null ? `${fmtNum(b.remainWh)} Wh` : "–");
  setSub("dgRemainSub",
    b.fullChargeWh != null || b.designWh != null
      ? `Kapazität: ${b.remainWh != null ? fmtNum(b.remainWh) : "--"} / ${b.fullChargeWh != null ? fmtNum(b.fullChargeWh) : "--"} Wh` +
        (b.designWh != null ? " · Design " + fmtNum(b.designWh) + " Wh" : "") +
        (b.designAh != null ? " · " + fmtNum(b.designAh) + " Ah" : "")
      : b.designAh != null
      ? `Nennkapazität: ${fmtNum(b.designAh)} Ah${b.deliveredWh != null ? " · geliefert: " + fmtNum(b.deliveredWh) + " Wh" : ""}`
      : "");
  setVal("dgCycles", b.cycles != null ? `${fmtNum(b.cycles)}` : "–");
  setVal("dgVoltage", b.voltage != null ? `${fmtDe(b.voltage, 2)} V` : "–");
  setVal("dgTemp", b.temp != null ? `${fmtDe(b.temp, 1)} °C` : "–");
  setVal("dgSerial", b.serial || "nicht ausgelesen");
  setVal("dgKm", s.totalKm != null ? `${fmtDe(s.totalKm, 2)} km` : "–");
  setSub("dgKmSub", [
    s.rideMin != null ? `Fahrzeit: ${Math.round(s.rideMin / 60)} h` : null,
    s.assistMin != null ? `davon mit Unterstützung: ${Math.round(s.assistMin / 60)} h` : null
  ].filter(Boolean).join(" · "));
  setVal("dgWheel", s.wheelMm != null ? `${fmtNum(s.wheelMm)} mm` : "–");
  setVal("dgFw", s.fw ? `v${s.fw}` : "–");
  setVal("dgHw", s.hw ? `v${s.hw}` : "–");

  const socBar = document.getElementById("dgSocBar");
  if (socBar) socBar.style.width = `${clamp(Number(b.soc) || 0, 0, 100)}%`;

  // SoH-Badge
  const sohBadge = document.getElementById("dgSohBadge");
  if (sohBadge) {
    if (b.soh == null) {
      sohBadge.className = "badge-info";
      sohBadge.textContent = "n. a.";
    } else if (b.soh >= 80) {
      sohBadge.className = "badge-ok";
      sohBadge.textContent = "gut";
    } else if (b.soh >= 60) {
      sohBadge.className = "badge-info";
      sohBadge.textContent = "verschleißbedingt";
    } else {
      sohBadge.className = "badge-err";
      sohBadge.textContent = "Akkutausch prüfen";
    }
  }

  renderDiagCells();
  renderDiagProfiles();
  renderDiagErrors();
  renderDiagFrameInfo();
}

function setVal(id, text) {
  const el = document.getElementById(id);
  if (el) el.textContent = text;
}

function setSub(id, text) {
  const el = document.getElementById(id);
  if (el) el.textContent = text || "–";
}

function renderDiagCells() {
  const wrap = document.getElementById("dgCellGrid");
  const stats = document.getElementById("dgCellStats");
  if (!wrap) return;
  const cells = diagState.battery.cells;
  if (!cells || !cells.length) {
    wrap.innerHTML = `<p class="hint" style="margin:0">Keine Zellspannungen ausgelesen (Kommando 0x22 abfragen).</p>`;
    if (stats) stats.textContent = "–";
    return;
  }
  const min = Math.min(...cells);
  const max = Math.max(...cells);
  const avg = cells.reduce((a, c) => a + c, 0) / cells.length;
  wrap.innerHTML = cells
    .map((v, i) => {
      const cls = v === min ? "cell-chip cell-min" : v === max ? "cell-chip cell-max" : "cell-chip";
      return `<div class="${cls}"><span class="cell-idx">Zelle ${i + 1}</span>${fmtDe(v, 3)} V</div>`;
    })
    .join("");
  if (stats) {
    const spread = (max - min) * 1000; // mV
    stats.textContent =
      `${cells.length} Zellen · min ${fmtDe(min, 3)} V · ø ${fmtDe(avg, 3)} V · max ${fmtDe(max, 3)} V · Spreizung ${Math.round(spread)} mV` +
      (spread > 100 ? " · ⚠ Spreizung erhöht" : "");
  }
}

function renderDiagProfiles() {
  const el = document.getElementById("dgProfiles");
  if (!el) return;
  const p = diagState.system.profiles;
  if (!p) {
    el.innerHTML = `<p class="hint" style="margin:0">Kein Stufenprofil ausgelesen (Kommando 0x32 abfragen).</p>`;
    return;
  }
  el.innerHTML = Object.entries(p)
    .map(([name, v]) => {
      const meta = MODE_META.find((m) => m.key === name.toUpperCase());
      const color = meta ? meta.color : "#94a3b8";
      return `<div class="mode-item"><div class="mode-name"><span class="mode-swatch" style="background:${color}"></span><span>${esc(name)}</span></div><div class="mode-val">${fmtNum(v)} %</div></div>`;
    })
    .join("");
}

function renderDiagErrors() {
  const el = document.getElementById("dgErrors");
  const badge = document.getElementById("dgErrBadge");
  if (!el) return;
  const e = diagState.errors;
  const warn = e.warnings || [];
  const info = e.infos || [];
  if (!e.active.length && !warn.length && !info.length && !e.historic.length) {
    el.innerHTML = `<p class="hint" style="margin:0">Fehlerspeicher leer bzw. nicht ausgelesen (Kommando 0x34 abfragen).</p>`;
    if (badge) { badge.className = "badge-info"; badge.textContent = "n. a."; }
    return;
  }
  const item = (err, cls, src) =>
    `<div class="err-item"><span class="err-code ${cls}">${err.code}</span><span class="err-text">${esc(err.text)}</span><span class="err-src">${src}</span></div>`;
  el.innerHTML =
    e.active.map((err) => item(err, "err-active", err.src || "aktiv")).join("") +
    warn.map((err) => item(err, "err-hist", err.src || "Warnung")).join("") +
    info.map((err) => item(err, "err-info", err.src || "Info")).join("") +
    e.historic.map((err) => item(err, "err-hist", err.src || "historisch")).join("");
  if (badge) {
    if (e.active.length > 0) { badge.className = "badge-err"; badge.textContent = `${e.active.length} aktiv`; }
    else if (warn.length > 0) { badge.className = "badge-info"; badge.textContent = `${warn.length} Warn.`; }
    else { badge.className = "badge-info"; badge.textContent = `${info.length} Info`; }
  }
}

function renderDiagFrameInfo() {
  const el = document.getElementById("dgFrameInfo");
  if (!el) return;
  const lf = diagState.lastFrame;
  const upd = diagState.lastUpdate ? diagState.lastUpdate.toLocaleTimeString("de-DE") : null;
  el.textContent =
    `Frames: ${diagState.frameCount} · CRC-Fehler: ${diagState.crcErrors} · ` +
    `letztes Kommando: ${lf ? `${lf.cmdHex} (${lf.name})` : "–"}${upd ? " · Update: " + upd : ""}`;
  const rawEl = document.getElementById("dgLastRaw");
  if (rawEl && lf) {
    rawEl.textContent = `RX ${lf.cmdHex} [${lf.frameLen} B]: ${lf.rawHex}`;
  }
}

// ==================== 12. AKKU-VERLAUF (localStorage) ======================

function loadHistory() {
  try {
    const raw = storageGet(HISTORY_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch (_) {}
  return [];
}

function saveHistory() {
  storageSet(HISTORY_STORAGE_KEY, JSON.stringify(appState.history));
}

appState.history = loadHistory();
appState.lastAutoSave = 0;

/** Aktuelle Akkuwerte als Verlaufsmessung speichern. */
function addHistoryMeasurement(source) {
  const b = diagState.battery;
  const s = diagState.system;
  if (b.soh == null && b.cycles == null && b.remainWh == null) {
    appendLog("ERR", "Keine Akkuwerte zum Speichern vorhanden – zuerst Diagnosedaten auslesen.");
    return false;
  }
  const serialInput = document.getElementById("inpSerialManual");
  const serial =
    b.serial ||
    (serialInput && serialInput.value.trim()) ||
    `OHNE-SN-${new Date().toISOString().slice(0, 10)}`;
  appState.history.push({
    ts: nowIso(),
    serial,
    soc: b.soc != null ? Math.round(b.soc) : null,
    soh: b.soh != null ? Math.round(b.soh) : null,
    remainWh: b.remainWh != null ? Math.round(b.remainWh * 10) / 10 : null,
    designWh: b.designWh != null ? Math.round(b.designWh * 10) / 10 : null,
    cycles: b.cycles != null ? Math.round(b.cycles) : null,
    voltage: b.voltage != null ? Math.round(b.voltage * 100) / 100 : null,
    temp: b.temp != null ? Math.round(b.temp * 10) / 10 : null,
    km: s.totalKm != null ? Math.round(s.totalKm * 100) / 100 : null,
    source: source || "manuell"
  });
  saveHistory();
  renderHistory();
  appendLog("SYS", `Messung für Akku ${serial} gespeichert (${source || "manuell"}).`);
  return true;
}

function maybeAutoSaveHistory() {
  const chk = document.getElementById("chkAutoSave");
  if (!chk || !chk.checked) return;
  const b = diagState.battery;
  if (b.soh == null && b.cycles == null) return;
  const now = Date.now();
  if (now - (appState.lastAutoSave || 0) < 60000) return; // max. 1×/Minute
  appState.lastAutoSave = now;
  addHistoryMeasurement("auto");
}

function deleteHistoryEntry(ts) {
  appState.history = appState.history.filter((h) => h.ts !== ts);
  saveHistory();
  renderHistory();
}

function clearAllHistory() {
  appState.history = [];
  saveHistory();
  renderHistory();
  appendLog("SYS", "Akku-Verlauf vollständig gelöscht.");
}

function renderHistory() {
  const select = document.getElementById("histSerial");
  const tbody = document.getElementById("histTableBody");
  const info = document.getElementById("histInfo");
  if (!select || !tbody) return;

  const serials = Array.from(new Set(appState.history.map((h) => h.serial))).sort();
  const current = select.value;
  select.innerHTML = serials.length
    ? serials.map((s) => `<option value="${esc(s)}">${esc(s)} (${appState.history.filter((h) => h.serial === s).length})</option>`).join("")
    : `<option value="">– keine Messungen –</option>`;
  if (serials.includes(current)) select.value = current;
  const activeSerial = select.value;

  const entries = appState.history
    .filter((h) => h.serial === activeSerial)
    .sort((a, b) => (a.ts < b.ts ? 1 : -1));

  if (!entries.length) {
    tbody.innerHTML = `<tr><td colspan="10" style="color:var(--muted)">Noch keine Messungen gespeichert. Im Tab „Diagnose" Werte auslesen und „Messung speichern" klicken.</td></tr>`;
    if (info) info.textContent = "Verlauf leer.";
    return;
  }

  const first = entries[entries.length - 1]; // älteste Messung
  const delta = (cur, ref) => {
    if (cur == null || ref == null) return "–";
    const d = Math.round((cur - ref) * 10) / 10;
    if (d === 0) return "±0";
    const cls = d < 0 ? "delta-neg" : "delta-pos";
    return `<span class="${cls}">${d > 0 ? "+" : ""}${fmtNum(d)}</span>`;
  };

  tbody.innerHTML = entries
    .map((h) => `<tr>
        <td>${fmtDateTime(h.ts)}</td>
        <td class="num">${h.soc != null ? h.soc + " %" : "–"}</td>
        <td class="num">${h.soh != null ? h.soh + " %" : "–"}</td>
        <td class="num">${h.remainWh != null ? fmtNum(h.remainWh) + " Wh" : "–"}</td>
        <td class="num">${delta(h.remainWh, first.remainWh)}</td>
        <td class="num">${h.cycles != null ? h.cycles : "–"}</td>
        <td class="num">${delta(h.cycles, first.cycles)}</td>
        <td class="num">${h.voltage != null ? fmtDe(h.voltage, 2) + " V" : "–"}</td>
        <td class="num">${h.km != null ? fmtDe(h.km, 0) + " km" : "–"}</td>
        <td><button class="small danger" data-del="${esc(h.ts)}" title="Eintrag löschen">×</button></td>
      </tr>`)
    .join("");

  if (info) {
    const days = Math.round((new Date(entries[0].ts) - new Date(first.ts)) / 86400000);
    info.textContent = `${entries.length} Messungen · Spanne: ${days} Tage · Delta seit erster Messung: SoH ${delta(entries[0].soh, first.soh)}, Zyklen ${delta(entries[0].cycles, first.cycles)}`;
  }
}

function exportHistoryCsv() {
  const serial = document.getElementById("histSerial") ? document.getElementById("histSerial").value : "";
  const entries = appState.history.filter((h) => h.serial === serial).sort((a, b) => (a.ts < b.ts ? -1 : 1));
  if (!entries.length) {
    appendLog("ERR", "Keine Messungen für den aktuellen Akku – nichts zu exportieren.");
    return;
  }
  const num = (v) => (v == null ? "" : String(v).replace(".", ","));
  const lines = [
    "Zeitstempel;Seriennummer;SoC (%);SoH (%);Kapazitaet (Wh);Design (Wh);Ladezyklen;Spannung (V);Temperatur (C);Kilometerstand (km);Quelle",
    ...entries.map((h) =>
      [h.ts, h.serial, num(h.soc), num(h.soh), num(h.remainWh), num(h.designWh), num(h.cycles), num(h.voltage), num(h.temp), num(h.km), h.source].join(";")
    )
  ];
  const blob = new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `ebike-akkuverlauf-${(serial || "ohne-sn").replace(/[^a-zA-Z0-9_-]/g, "")}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  appendLog("SYS", `Verlauf als CSV exportiert (${entries.length} Messungen).`);
}

// ==================== 13. DRUCKBERICHT (@media print) ======================

/**
 * Baut den Werkstatt-Prüfbericht im versteckten #printReport auf.
 * Wird vor jedem Drucken aufgerufen (Button + beforeprint-Event),
 * damit immer die aktuellen Diagnose- und Verlaufswerte drinstehen.
 */
function buildPrintReport() {
  const el = document.getElementById("printReport");
  if (!el) return;
  const r = appState.report;
  const b = diagState.battery;
  const s = diagState.system;
  const e = diagState.errors;
  const now = new Date();
  const created = now.toLocaleDateString("de-DE") + ", " + now.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
  const val = (v, unit, dec) => (v == null ? "–" : fmtDe(v, dec) + (unit ? " " + unit : ""));
  const valInt = (v, unit) => (v == null ? "–" : v + (unit ? " " + unit : ""));

  // Fallbacks: wenn noch nichts live ausgelesen wurde, Berichtswerte nutzen
  const soh = b.soh != null ? b.soh : r.overview.batterySohPercent;
  const soc = b.soc != null ? b.soc : r.overview.batterySocPercent;
  const cycles = b.cycles != null ? b.cycles : r.overview.chargeCycles;
  const voltage = b.voltage != null ? b.voltage : r.overview.voltageV;
  const totalKm = s.totalKm != null ? s.totalKm : r.overview.totalDistanceKm;
  const serial = b.serial || "–";

  // Zellspannungen
  let cellsHtml = `<p class="pr-muted">Keine Einzelzellspannungen ausgelesen.</p>`;
  if (b.cells && b.cells.length) {
    const min = Math.min(...b.cells);
    const max = Math.max(...b.cells);
    const avg = b.cells.reduce((a, c) => a + c, 0) / b.cells.length;
    cellsHtml = `
      <div class="pr-cells">${b.cells.map((v, i) => `<span>Z${i + 1}: ${fmtDe(v, 3)} V</span>`).join("")}</div>
      <p class="pr-muted" style="margin:2mm 0 0">min ${fmtDe(min, 3)} V · ø ${fmtDe(avg, 3)} V · max ${fmtDe(max, 3)} V · Spreizung ${Math.round((max - min) * 1000)} mV</p>`;
  }

  // Fehlerspeicher nach Schweregrad
  const errRows = [];
  const sevLabel = { ERROR: "Störung", CRITICAL_ERROR: "kritische Störung", WARNING: "Warnung", INFO: "Info" };
  e.active.forEach((err) => errRows.push(`<tr><td class="pr-err-active">${err.code}</td><td>Störung</td><td>${esc(err.text || "")}</td><td>${esc(err.src || "")}</td></tr>`));
  (e.warnings || []).forEach((err) => errRows.push(`<tr><td>${err.code}</td><td>Warnung</td><td>${esc(err.text || "")}</td><td>${esc(err.src || "")}</td></tr>`));
  (e.infos || []).forEach((err) => errRows.push(`<tr><td>${err.code}</td><td>Info</td><td>${esc(err.text || "")}</td><td>${esc(err.src || "")}</td></tr>`));
  e.historic.forEach((err) => errRows.push(`<tr><td>${err.code}</td><td>historisch</td><td>${esc(err.text || "")}</td><td>${esc(err.src || "")}</td></tr>`));
  const errHtml = errRows.length
    ? `<table class="pr-table"><thead><tr><th>Code</th><th>Status</th><th>Bedeutung (inoffizielle Zuordnung)</th><th>Komponente / Zeitpunkt</th></tr></thead><tbody>${errRows.join("")}</tbody></table>`
    : `<p class="pr-muted">Fehlerspeicher leer bzw. nicht ausgelesen.</p>`;

  // Stufenprofil
  let profileHtml = "–";
  if (s.profiles) {
    profileHtml = Object.entries(s.profiles).map(([k, v]) => `${esc(k)} ${fmtNum(v)} %`).join(" · ");
  }

  // Verlauf für die aktuelle Seriennummer (neueste zuerst, max. 20)
  const historyEntries = appState.history
    .filter((h) => h.serial === serial || serial === "–")
    .sort((a, b2) => (a.ts < b2.ts ? 1 : -1))
    .slice(0, 20);
  const historyHtml = historyEntries.length
    ? `<table class="pr-table"><thead><tr><th>Datum</th><th>SoC</th><th>SoH</th><th>Kapazität</th><th>Zyklen</th><th>Spannung</th><th>km</th></tr></thead><tbody>
        ${historyEntries.map((h) => `<tr>
          <td>${fmtDateTime(h.ts)}</td>
          <td class="pr-num">${h.soc != null ? h.soc + " %" : "–"}</td>
          <td class="pr-num">${h.soh != null ? h.soh + " %" : "–"}</td>
          <td class="pr-num">${h.remainWh != null ? fmtNum(h.remainWh) + " Wh" : "–"}</td>
          <td class="pr-num">${h.cycles != null ? h.cycles : "–"}</td>
          <td class="pr-num">${h.voltage != null ? fmtDe(h.voltage, 2) + " V" : "–"}</td>
          <td class="pr-num">${h.km != null ? fmtDe(h.km, 0) + " km" : "–"}</td>
        </tr>`).join("")}
      </tbody></table>`
    : `<p class="pr-muted">Keine Verlaufsmessungen für Akku ${esc(serial)} gespeichert.</p>`;

  el.innerHTML = `
    <div class="pr-head">
      <div>
        <h1>Werkstatt-Diagnosebericht</h1>
        <div class="pr-sub">${esc(r.bike.brand)} ${esc(r.bike.model || "")} · ${esc(r.bike.productLine)} · ID ${esc(r.bike.ebikeId)}</div>
      </div>
      <div class="pr-sub">
        erstellt: ${created}<br/>
        eBike-Diagnose-Tool v${APP_VERSION} · WebUSB/BES3<br/>
        ${esc(r.dealer.name)}
      </div>
    </div>

    <div class="pr-section">
      <h2>Akku</h2>
      <table class="pr-table">
        <tbody>
          <tr><th>Seriennummer</th><td>${esc(serial)}</td><th>Akkuschlossnummer</th><td>${esc(r.bike.batteryLockNumber)}</td></tr>
          <tr><th>State of Health (SoH)</th><td class="pr-num">${valInt(soh, "%")}</td><th>Ladezyklen</th><td class="pr-num">${cycles != null ? fmtDe(cycles, 1) : "–"}</td></tr>
          <tr><th>Kapazität (Rest / Voll)</th><td class="pr-num">${val(b.remainWh, "Wh")} / ${val(b.fullChargeWh, "Wh")}</td><th>Design-Kapazität</th><td class="pr-num">${b.designWh != null ? val(b.designWh, "Wh") : "–"}${b.designAh != null ? " (" + fmtDe(b.designAh, 1) + " Ah)" : ""}</td></tr>
          <tr><th>Gesamtspannung</th><td class="pr-num">${voltage != null ? fmtDe(voltage, 2) + " V" : "–"}</td><th>Temperatur</th><td class="pr-num">${val(b.temp, "°C", 1)}</td></tr>
          <tr><th>Ladezustand (SoC)</th><td class="pr-num">${valInt(soc, "%")}</th><th>Diagnosezeitpunkt</th><td>${created}</td></tr>
          <tr><th>Akku-Produkt</th><td colspan="3">${esc(b.product || r.bike.productLine || "–")}</td></tr>
        </tbody>
      </table>
    </div>

    <div class="pr-section">
      <h2>Einzelzellspannungen</h2>
      ${cellsHtml}
    </div>

    <div class="pr-section">
      <h2>Motor &amp; System</h2>
      <table class="pr-table">
        <tbody>
          <tr><th>Gesamtstrecke</th><td class="pr-num">${val(totalKm, "km")}</td><th>Radumfang (eingestellt)</th><td class="pr-num">${val(s.wheelMm, "mm", 0)}</td></tr>
          <tr><th>Unterstützungsstufen</th><td>${esc(profileHtml)}</td><th>Fahrzeit (gesamt / mit Unterstützung)</th><td class="pr-num">${s.rideMin != null ? Math.round(s.rideMin / 60) + " h" : "–"} / ${s.assistMin != null ? Math.round(s.assistMin / 60) + " h" : "–"}</td></tr>
          <tr><th>Firmware</th><td>${s.fw ? "v" + esc(s.fw) : "–"}</td><th>Hardware</th><td>${s.hw ? "v" + esc(s.hw) : "–"}</td></tr>
          <tr><th>Software / Update</th><td>${esc(r.overview.softwareVersion || (s.fw ? "FW v" + s.fw : "–"))}</td><th>Max. Unterstützung</th><td>${r.bike.maxSupportSpeed != null ? esc(r.bike.maxSupportSpeed) + " km/h" : "–"}</td></tr>
          <tr><th>Motor-Seriennummer</th><td>${esc(s.serial || "–")}</td><th>Serviceintervall</th><td>${(() => { const sv = diagState.service; return sv && sv.thresholdKm != null && sv.remainingKm != null && sv.remainingKm <= 0 && sv.thresholdKm > 0 ? "0 km (Schwelle: " + fmtDe(sv.thresholdKm, 0) + " km)" : val(r.overview.serviceIntervalKm, "km", 0); })()}</td></tr>
          <tr><th>Bedieneinheit</th><td>${esc((appState.bes3 && appState.bes3.remote && appState.bes3.remote.product) || "–")}</td><th>Antrieb-Teilenummer</th><td>${esc((appState.bes3 && appState.bes3.drive && appState.bes3.drive.part) || "–")}</td></tr>
        </tbody>
      </table>
    </div>

    <div class="pr-section">
      <h2>Fehlerspeicher</h2>
      ${errHtml}
    </div>

    ${(r.notes && r.notes.trim()) ? `
    <div class="pr-section">
      <h2>Werkstatt-Notizen</h2>
      <p style="margin:0;white-space:pre-wrap;">${esc(r.notes.trim())}</p>
    </div>` : ""}

    <div class="pr-section">
      <h2>Akku-Verlauf (lokal erfasst)</h2>
      ${historyHtml}
    </div>

    <div class="pr-sign">
      <div>Werkstatt / Techniker</div>
      <div>Datum / Unterschrift Kunde</div>
    </div>

    <div class="pr-foot">
      <span>Diagnosewerte aus PROTOCOL_MAP-Kalibrierung – BES3-Offsets sind werkseitig nicht dokumentiert.</span>
      <span>Fehlercode-Texte: inoffizielle Zuordnung, mit offizieller Bosch-Liste abgleichen.</span>
    </div>
  `;
}

function printReportNow() {
  buildPrintReport();
  window.print();
}

// ============ 14. OFFLINE-A4-PDF-GENERATOR (VANILLA JS, 2 SEITEN) ==========
// (unverändert aus der Vorgängerversion übernommen – erzeugt ein PDF ohne
//  externe Bibliotheken; der Druckweg über window.print() ist Abschnitt 13.)

const WIN1252_MAP = {
  0x20ac: 0x80, 0x201a: 0x82, 0x0192: 0x83, 0x201e: 0x84, 0x2026: 0x85,
  0x2020: 0x86, 0x2021: 0x87, 0x02c6: 0x88, 0x2030: 0x89, 0x0160: 0x8a,
  0x2039: 0x8b, 0x0152: 0x8c, 0x017d: 0x8e, 0x2018: 0x91, 0x2019: 0x92,
  0x201c: 0x93, 0x201d: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97,
  0x02dc: 0x98, 0x2122: 0x99, 0x0161: 0x9a, 0x203a: 0x9b, 0x0153: 0x9c,
  0x017e: 0x9e, 0x0178: 0x9f
};

function pdfEncodeText(text) {
  const str = String(text ?? "");
  let out = "";
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code === 0x5c || code === 0x28 || code === 0x29) {
      out += "\\" + str[i];
    } else if (code >= 0x20 && code <= 0x7e) {
      out += str[i];
    } else if (code >= 0xa0 && code <= 0xff) {
      out += "\\" + code.toString(8).padStart(3, "0");
    } else if (WIN1252_MAP[code]) {
      out += "\\" + WIN1252_MAP[code].toString(8).padStart(3, "0");
    } else {
      out += "-";
    }
  }
  return out;
}

function buildBoschPdfBytes(r) {
  const ov = r.overview;
  const bk = r.bike;
  const dl = r.dealer;
  const st = r.statistics;

  const pages = [];

  // Null-sichere Wertformatierung: "-- km" statt "null km" bei nicht
  // ausgelesenen Feldern (neutraler Grundzustand / Teil-Auslesung)
  const val = (v, unit = "", dec = 2) => {
    if (v === null || v === undefined || v === "" || (typeof v === "number" && Number.isNaN(v))) {
      return unit ? `-- ${unit}` : "-";
    }
    return `${fmtDe(v, dec)}${unit ? " " + unit : ""}`;
  };
  const createdDate = new Date().toLocaleDateString("de-DE");

  function createCanvas() {
    const cmds = [];
    return {
      rectFill(x, y, w, h, rgb) {
        cmds.push(`${rgb} rg ${x} ${y} ${w} ${h} re f`);
      },
      rectStroke(x, y, w, h, rgb, lw = 0.6) {
        cmds.push(`${lw} w ${rgb} RG ${x} ${y} ${w} ${h} re S`);
      },
      line(x1, y1, x2, y2, rgb = "0.78 0.80 0.84", lw = 0.7) {
        cmds.push(`${lw} w ${rgb} RG ${x1} ${y1} m ${x2} ${y2} l S`);
      },
      text(x, y, txt, size = 10, bold = false, rgb = "0.10 0.12 0.16") {
        const font = bold ? "/F2" : "/F1";
        cmds.push(`BT ${font} ${size} Tf ${rgb} rg 1 0 0 1 ${x} ${y} Tm (${pdfEncodeText(txt)}) Tj ET`);
      },
      boxField(x, y, w, h, label, value, valueSize = 10) {
        this.rectFill(x, y, w, h, "0.95 0.96 0.97");
        this.rectStroke(x, y, w, h, "0.86 0.88 0.91", 0.5);
        this.text(x + 10, y + h - 14, label, 8, true, "0.35 0.39 0.45");
        this.text(x + 10, y + h - 29, value, valueSize, false, "0.08 0.10 0.14");
      },
      build() {
        return cmds.join("\n");
      }
    };
  }

  // -------------------- SEITE 1 --------------------
  const p1 = createCanvas();
  p1.text(40, 792, "eBike-Diagnosebericht", 20, true, "0.12 0.15 0.20");
  p1.text(40, 773, [bk.brand, bk.model].filter(Boolean).join(" ") || "-", 13, false, "0.30 0.34 0.40");
  p1.text(485, 792, "BES3", 16, true, "0.15 0.18 0.24");
  p1.line(40, 758, 555, 758, "0.75 0.78 0.82", 1.0);

  // Übersicht
  p1.text(40, 734, "Übersicht", 13, true);
  p1.boxField(40, 680, 250, 42, "Gesamtstrecke", val(ov.totalDistanceKm, "km"));
  const svcPdf = appState.diag.service;
  const svcTxtPdf =
    svcPdf && svcPdf.thresholdKm != null && svcPdf.remainingKm != null && svcPdf.remainingKm <= 0 && svcPdf.thresholdKm > 0
      ? `0 km verbleibend (Schwelle: ${fmtDe(svcPdf.thresholdKm, 0)} km)`
      : val(ov.serviceIntervalKm, "km", 0);
  p1.boxField(305, 680, 250, 42, "Serviceintervall", svcTxtPdf);

  // Akku-Kompaktzeile: SoC, SoH, Kapazität (Rest/Voll + Design/Ah), Zyklen, Spannung, Temperatur
  const bdiag = appState.diag.battery;
  const battParts = [];
  if (ov.batterySocPercent != null) battParts.push(`SoC: ${ov.batterySocPercent} %`);
  if (ov.batterySohPercent != null) battParts.push(`SoH: ${ov.batterySohPercent} %`);
  if (bdiag.remainWh != null || bdiag.fullChargeWh != null) {
    battParts.push(
      `Kap.: ${bdiag.remainWh != null ? fmtDe(bdiag.remainWh, 0) : "-"} / ` +
      `${bdiag.fullChargeWh != null ? fmtDe(bdiag.fullChargeWh, 0) : "-"} Wh` +
      (bdiag.designWh != null || bdiag.designAh != null
        ? ` (Design: ${bdiag.designWh != null ? fmtDe(bdiag.designWh, 0) : "-"} Wh${bdiag.designAh != null ? " · " + fmtDe(bdiag.designAh, 1) + " Ah" : ""})`
        : "")
    );
  }
  if (ov.chargeCycles != null) battParts.push(`${fmtDe(ov.chargeCycles, 1)} Zyklen`);
  if (ov.voltageV) battParts.push(`${ov.voltageV} V`);
  if (bdiag.temp != null) battParts.push(`${fmtDe(bdiag.temp, 1)} °C`);
  p1.boxField(40, 630, 250, 42, "Ladezustand des Akkus", battParts.length ? battParts.join(" | ") : "-- %", 7);
  p1.boxField(305, 630, 250, 42, "Softwareversion", ov.softwareVersion || "-", 8.5);

  p1.boxField(40, 580, 250, 42, "Genereller Zustand", ov.generalStatus || "-");
  p1.boxField(305, 580, 250, 42, "Fehler", ov.errorSummary || "-");

  // eBike Informationen
  p1.text(40, 546, "eBike Informationen", 13, true);
  p1.boxField(40, 492, 250, 42, "Modell", bk.model || "-");
  p1.boxField(305, 492, 250, 42, "Marke", bk.brand || "-");

  p1.boxField(40, 442, 250, 42, "Produktlinie", bk.productLine || "-");
  p1.boxField(305, 442, 250, 42, "eBike-ID", bk.ebikeId || "-");

  p1.boxField(40, 392, 250, 42, "Akkuschlossnummer", bk.batteryLockNumber || "-");
  p1.boxField(305, 392, 250, 42, "Max. Unterstützungsgeschwindigkeit", val(bk.maxSupportSpeed, "km/h", 0));

  // Komponenten (Live-Auslesung): Akku, Motor, Bedieneinheit, Radumfang
  p1.text(40, 358, "Komponenten", 13, true);
  {
    const bes = appState.bes3 || null;
    const bt = bes && bes.battery ? bes.battery : null;
    const du = bes && bes.drive ? bes.drive : null;
    const rc = bes && bes.remote ? bes.remote : null;
    const compLines = [];
    if (bt && (bt.product || bt.serial)) {
      compLines.push(
        "Akku: " +
          [bt.product || "-", bt.serial ? "SN: " + bt.serial : null, bt.hw ? "HW v" + bt.hw : null]
            .filter(Boolean)
            .join(", ")
      );
    }
    if (du && (du.serial || du.hw || du.sw)) {
      compLines.push(
        "Motor: " +
          [du.serial ? "SN " + du.serial : null, du.hw ? "HW v" + du.hw : null, du.sw ? "SW v" + du.sw : null]
            .filter(Boolean)
            .join(", ")
      );
    }
    if (rc && rc.product) {
      compLines.push(
        "Bedieneinheit: " + [rc.product, rc.sw ? "SW v" + rc.sw : null].filter(Boolean).join(", ")
      );
    }
    if (appState.diag.system.wheelMm != null) {
      compLines.push("Radumfang: " + fmtDe(appState.diag.system.wheelMm, 0) + " mm");
    }
    let compY = 344;
    if (compLines.length === 0) compLines.push("- (noch nicht ausgelesen)");
    for (const line of compLines) {
      p1.text(40, compY, line, 9, false, "0.10 0.12 0.16");
      compY -= 14;
    }
  }

  // Werkstattinformation (optional, Standard: leer)
  p1.text(40, 254, "Werkstattinformation", 13, true);
  p1.rectFill(40, 150, 515, 88, "0.95 0.96 0.97");
  p1.rectStroke(40, 150, 515, 88, "0.86 0.88 0.91", 0.5);

  p1.text(50, 222, "Adresse", 8.5, true, "0.35 0.39 0.45");
  p1.text(50, 207, dl.name || "-", 9.5, false);
  p1.text(50, 193, dl.street || "-", 9.5, false);
  p1.text(50, 179, dl.zipCity || "-", 9.5, false);

  p1.rectFill(252, 176, 44, 36, "0.88 0.90 0.93");
  p1.text(263, 188, dl.dealerNumber || "-", 16, true, "0.20 0.24 0.30");

  p1.text(320, 222, "Kontakt", 8.5, true, "0.35 0.39 0.45");
  p1.text(320, 207, `Telefon: ${dl.phone || "-"}`, 9.5, false);
  p1.text(320, 193, `E-Mail: ${dl.email || "-"}`, 9.5, false);
  p1.text(320, 179, `Webseite: ${dl.website || "-"}`, 9.5, false);

  // Footer Seite 1
  p1.line(40, 56, 555, 56, "0.75 0.78 0.82", 0.7);
  p1.text(40, 42, "Seite 1", 8, false, "0.40 0.44 0.50");
  p1.text(305, 42, `Erstellungsdatum: ${createdDate} | ${r.meta.toolVersion}`, 8, false, "0.40 0.44 0.50");
  pages.push(p1.build());

  // -------------------- SEITE 2 --------------------
  const p2 = createCanvas();
  p2.text(40, 792, "eBike-Diagnosebericht", 20, true, "0.12 0.15 0.20");
  p2.text(40, 773, [bk.brand, bk.model].filter(Boolean).join(" ") || "-", 13, false, "0.30 0.34 0.40");
  p2.text(485, 792, "BES3", 16, true, "0.15 0.18 0.24");
  p2.line(40, 758, 555, 758, "0.75 0.78 0.82", 1.0);

  p2.text(40, 734, `eBike-Statistiken (seit: ${st.since || "-"})`, 13, true);

  function drawModeBlock(topY, title, totalStr, mapObj, unit) {
    p2.text(40, topY, title, 10, true, "0.30 0.34 0.40");
    p2.text(40, topY - 18, totalStr, 15, true, "0.08 0.10 0.14");

    const colW = 85;
    MODE_META.forEach((m, idx) => {
      const cx = 40 + idx * colW;
      const cy = topY - 62;
      p2.rectFill(cx, cy, colW - 4, 34, "0.95 0.96 0.97");
      p2.text(cx + 6, cy + 21, m.label, 7.5, true, "0.35 0.39 0.45");
      // null = noch nicht ausgelesen → "-"; 0 = echter Messwert → "0"
      const raw = mapObj ? mapObj[m.key] : null;
      const vTxt =
        raw === null || raw === undefined
          ? "-"
          : Number(raw) === 0
          ? "0"
          : `${fmtDe(raw, 2)} ${unit}`;
      p2.text(cx + 6, cy + 8, vTxt, 8.5, false, "0.10 0.12 0.16");
    });
    p2.line(40, topY - 74, 555, topY - 74, "0.86 0.88 0.91", 0.6);
  }

  drawModeBlock(
    704,
    "Gefahrene Distanz",
    val(st.totalDistanceKm, "km"),
    st.distanceByModeKm,
    "km"
  );

  drawModeBlock(
    604,
    "Energieverbrauch (Unterstützungsmodi)",
    val(st.modeEnergyKwh, "kWh"),
    st.energyByModeKwh,
    "kWh"
  );

  drawModeBlock(
    504,
    "Durchschnittlicher Energieverbrauch",
    val(st.avgConsumptionWhKm, "Wh/km"),
    st.avgConsumptionByModeWhKm,
    "Wh/km"
  );

  // Energie Gesamt & Betriebszeit (Fehlende Nebenverbraucher → „–“ statt leerer kWh)
  p2.boxField(40, 366, 250, 44, "Energieverbrauch (Antriebseinheit)", val(st.driveEnergyKwh, "kWh"), 12);
  p2.boxField(
    305, 366, 250, 44,
    "Energieverbrauch (ohne Antriebseinheit)",
    st.nonDriveEnergyKwh != null ? val(st.nonDriveEnergyKwh, "kWh") : "–",
    12
  );

  p2.boxField(40, 312, 515, 42, "Gesamter Energieverbrauch", val(st.totalEnergyKwh, "kWh"), 12);

  p2.boxField(40, 256, 250, 44, "Gesamtbetriebszeit mit Unterstützungsmodi", val(st.activeHours, "h", 0), 12);
  p2.boxField(305, 256, 250, 44, "Gesamtbetriebszeit", val(st.totalHours, "h", 0), 12);

  // Fehlerspeicher (Live-Auslesung) – Code/Schweregrad/Komponente
  p2.text(40, 230, "Fehlerspeicher", 13, true);
  {
    const issues = appState.bes3 && Array.isArray(appState.bes3.issues) ? appState.bes3.issues : [];
    let issueY = 214;
    if (issues.length === 0) {
      p2.text(40, issueY, "keine Einträge", 9, false, "0.35 0.39 0.45");
    } else {
      for (const iss of issues.slice(0, 10)) {
        const line =
          (iss.code || "?") + " · " + (iss.severity || "?") + " · " + (iss.component || "-") +
          (iss.text ? " · " + iss.text : "");
        p2.text(40, issueY, line.slice(0, 110), 9, false, "0.10 0.12 0.16");
        issueY -= 13;
      }
    }
  }

  // Footer Seite 2
  p2.line(40, 56, 555, 56, "0.75 0.78 0.82", 0.7);
  p2.text(40, 42, "Seite 2", 8, false, "0.40 0.44 0.50");
  p2.text(305, 42, `Erstellungsdatum: ${createdDate} | ${r.meta.toolVersion}`, 8, false, "0.40 0.44 0.50");
  pages.push(p2.build());

  // PDF Objekt-Struktur zusammenbauen (exakte Byte-Offsets)
  const objects = [];
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>";
  objects[3] =
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> /Contents 7 0 R >>";
  objects[4] =
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> /Contents 8 0 R >>";
  objects[5] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";
  objects[6] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>";
  objects[7] = `<< /Length ${pages[0].length} >>\nstream\n${pages[0]}\nendstream`;
  objects[8] = `<< /Length ${pages[1].length} >>\nstream\n${pages[1]}\nendstream`;

  let pdf = "%PDF-1.4\n";
  const offsets = [0];

  for (let i = 1; i < objects.length; i++) {
    offsets[i] = pdf.length;
    pdf += `${i} 0 obj\n${objects[i]}\nendobj\n`;
  }

  const xrefOffset = pdf.length;
  pdf += `xref\n0 ${objects.length}\n`;
  pdf += "0000000000 65535 f \n";
  for (let i = 1; i < objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }

  pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;

  const bytes = new Uint8Array(pdf.length);
  for (let i = 0; i < pdf.length; i++) {
    bytes[i] = pdf.charCodeAt(i) & 0xff;
  }
  return bytes;
}

function downloadReportPdf() {
  const pdfBytes = buildBoschPdfBytes(appState.report);
  const blob = new Blob([pdfBytes], { type: "application/pdf" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const safeId = (appState.report.bike.ebikeId || "").replace(/[^a-zA-Z0-9_-]/g, "");
  const safeBrand = (appState.report.bike.brand || "Diagnose").replace(/[^a-zA-Z0-9_-]/g, "");
  a.href = url;
  a.download = `eBike-Bericht-${safeBrand}${safeId ? "-" + safeId : ""}-${new Date().toISOString().slice(0, 10)}.pdf`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  appendLog("SYS", "2-seitiger A4-PDF-Bericht mit den aktuell ausgelesenen Werten erzeugt und heruntergeladen.");
}

// ==================== 15. WEBUSB-VERBINDUNG & SNIFFER ======================

function appendLog(direction, message, rawBytes = null) {
  if (typeof document === "undefined") return;
  const logBox = document.getElementById("logBox");
  if (!logBox) return;
  const now = new Date();
  const timeStr = now.toTimeString().split(" ")[0];

  appState.usb.sessionLog.push({
    timestamp: now.toISOString(),
    direction,
    message,
    hex: rawBytes ? bytesToHex(rawBytes) : null
  });

  const line = document.createElement("div");
  line.className = "log-line";
  const cls =
    direction === "TX"
      ? "dir-tx"
      : direction === "RX"
      ? "dir-rx"
      : direction === "ERR"
      ? "dir-err"
      : "dir-sys";
  const hexStr = rawBytes ? ` [${rawBytes.length}B] ${bytesToHex(rawBytes)}` : "";
  line.innerHTML = `<span style="color:#64748b">${timeStr}</span> <strong class="${cls}">[${direction}]</strong> ${esc(message)}${hexStr}`;
  logBox.appendChild(line);
  while (logBox.childNodes.length > 400) logBox.removeChild(logBox.firstChild);
  logBox.scrollTop = logBox.scrollHeight;
}

function updateUsbUi(connected) {
  document.getElementById("statusDot").classList.toggle("connected", connected);
  document.getElementById("statusLabel").textContent = connected ? "Verbunden" : "Offline";
  document.getElementById("btnConnect").disabled = connected;
  document.getElementById("btnDisconnect").disabled = !connected;
  document.getElementById("btnPoll").disabled = !connected;
  document.getElementById("btnSendHex").disabled = !connected;
  const btnPollAll = document.getElementById("btnPollAll");
  if (btnPollAll) btnPollAll.disabled = !connected;

  const metaEl = document.getElementById("deviceMeta");
  if (connected && appState.usb.device) {
    const d = appState.usb.device;
    metaEl.textContent =
      `Aktiv: ${d.productName || "BES3-Steuergerät"} (VID 0x${d.vendorId.toString(16).toUpperCase()}, PID 0x${d.productId.toString(16).toUpperCase()}) · Interface 0 · EP 3/4 · MCSP-Bridge`;
  } else {
    metaEl.textContent =
      "Stecke ein USB-C-Datenkabel in die Buchse unter der Gummikappe deiner Bedieneinheit und schalte das E-Bike ein.";
  }
}

// ---- Echte BES3-Verbindung (Portiert aus bes3-workshop, MIT/CC BY 4.0) ----
let bes3Transport = null; // Bes3WebUsbTransport-Instanz
let bes3Engine = null;    // Bes3Engine-Instanz
let bes3KeepaliveTimer = null;
let bes3KeepaliveRunning = false;
let bes3KeepaliveMisses = 0;

// bes3.js-Symbole auflösen: Im Browser sind die Top-Level-Deklarationen von
// bes3.js als globale Bindungen sichtbar; unter Node (domsmoke.cjs/Selftest)
// wird stattdessen per require geladen.
const bes3NS =
  typeof BES3_VENDOR_ID !== "undefined"
    ? {
        BES3_VENDOR_ID,
        BES3_PRODUCT_IDS,
        BES3_EP_IN,
        BES3_EP_OUT,
        Bes3WebUsbTransport,
        Bes3MockTransport,
        Bes3Engine,
        bes3CreateDemoData,
        bes3ModeKey,
        bes3DeriveDesignWh
      }
    : typeof require !== "undefined"
    ? require("./bes3.js")
    : {};

/** Sniffer-Hook für bes3.js: TX/RX-Frames und Statusmeldungen ins Log. */
function bes3LogHook(dir, message, bytes) {
  if (dir === "TX" || dir === "RX" || dir === "ERR") {
    appendLog(dir, message, bytes || null);
  } else {
    appendLog("SYS", message, null);
  }
}

async function connectUsb() {
  switchTab("tabUsb");
  if (typeof navigator === "undefined" || !("usb" in navigator)) {
    document.getElementById("webusbWarning").style.display = "block";
    return;
  }

  try {
    const useFilter = document.getElementById("chkBoschFilter").checked;
    const filters = useFilter
      ? bes3NS.BES3_PRODUCT_IDS.map((pid) => ({ vendorId: bes3NS.BES3_VENDOR_ID, productId: pid }))
      : [];
    const device = await navigator.usb.requestDevice({ filters });

    appendLog(
      "SYS",
      `Verbinde mit ${device.productName || "BES3-Steuergerät"} ` +
        `(VID 0x${device.vendorId.toString(16).toUpperCase()}, PID 0x${device.productId.toString(16).toUpperCase()}) …`
    );
    const transport = new bes3NS.Bes3WebUsbTransport(device, bes3LogHook);
    await transport.open(); // open + claimInterface(0) + Bridge-Init + MCSP-Handshake

    bes3Transport = transport;
    bes3Engine = new bes3NS.Bes3Engine(transport, bes3LogHook);
    appState.usb.device = device;
    appState.usb.interfaceNumber = 0;
    appState.usb.endpointIn = bes3NS.BES3_EP_IN;
    appState.usb.endpointOut = bes3NS.BES3_EP_OUT;
    bes3KeepaliveMisses = 0;
    startBes3Keepalive();

    updateUsbUi(true);
    appendLog("SYS", "BES3-Verbindung bereit (USB-MCSP-Bridge initialisiert, Handshake abgeschlossen).");
  } catch (err) {
    appendLog("ERR", `Verbindung fehlgeschlagen: ${err.message}`);
    await disconnectUsb(true);
  }
}

async function disconnectUsb(silent = false) {
  stopBes3Keepalive();
  if (bes3Engine) {
    bes3Engine.abort();
    bes3Engine = null;
  }
  if (bes3Transport) {
    try {
      await bes3Transport.close();
    } catch (_) {}
    bes3Transport = null;
  }
  appState.usb.device = null;
  appState.usb.interfaceNumber = null;
  appState.usb.endpointIn = null;
  appState.usb.endpointOut = null;
  updateUsbUi(false);
  if (!silent) appendLog("SYS", "USB-Verbindung getrennt.");
}

/** Keepalive: RPC setzt den Inaktivitäts-Shutdown-Timer des Bikes zurück. */
function startBes3Keepalive() {
  stopBes3Keepalive();
  bes3KeepaliveTimer = setInterval(async () => {
    if (!bes3Engine || bes3KeepaliveRunning || bes3Engine.busyCount > 0) return;
    bes3KeepaliveRunning = true;
    try {
      const ok = await bes3Engine.keepalive();
      bes3KeepaliveMisses = ok ? 0 : bes3KeepaliveMisses + 1;
      if (bes3KeepaliveMisses >= 3) {
        appendLog("ERR", "Keepalive: 3× keine Antwort – Verbindung wird getrennt.");
        await disconnectUsb(true);
      }
    } catch (_) {
      /* Transport-Wegbruch behandelt disconnectUsb */
    } finally {
      bes3KeepaliveRunning = false;
    }
  }, 15000);
}

function stopBes3Keepalive() {
  if (bes3KeepaliveTimer) {
    clearInterval(bes3KeepaliveTimer);
    bes3KeepaliveTimer = null;
  }
}

/** Manuellen Hex-Frame über die BES3-Bridge senden (Roh-MCSP, für Tests). */
async function sendUsbBytes(bytes, label) {
  if (!bes3Transport) return;
  try {
    await bes3Transport.doMcspWrite(bytes);
    appendLog("TX", label, bytes);
  } catch (err) {
    appendLog("ERR", `Sendefehler: ${err.message}`);
  }
}

/**
 * Vollständige BES3-Diagnose über das echte Protokoll auslesen und in das
 * Berichts-Dashboard übernehmen (Akku, Antrieb, Modi, Fehlerspeicher, Service).
 */
async function runBes3Diagnosis() {
  if (!bes3Engine) {
    appendLog("ERR", "Keine BES3-Verbindung – zuerst „Verbinden“ (USB-C am Steuergerät).");
    return;
  }
  const btn = document.getElementById("btnPollAll");
  try {
    if (btn) btn.disabled = true;
    appendLog("SYS", "BES3-Diagnose gestartet (echtes Protokoll: MCSP-0x30-Frames, MessageBus-Adressen, Protobuf) …");
    const result = await bes3Engine.readDashboard();
    applyBes3Result(result);
    appendLog(
      "SYS",
      `Diagnose abgeschlossen: ${result.components.length} Komponente(n), ` +
        `${result.issues.length} Fehlerspeicher-Eintrag/Einträge – Dashboard & PDF aktualisiert.`
    );
  } catch (err) {
    appendLog("ERR", "Diagnose fehlgeschlagen: " + (err && err.message ? err.message : err));
  } finally {
    if (btn) btn.disabled = !appState.usb.device;
  }
}

/**
 * „Demo-Daten simulieren“: simuliertes E-Bike über einen Mock-Transport,
 * der dieselbe echte BES3-Protokoll-Pipeline durchläuft (Frame-Bau,
 * Protobuf-Decoder, Dashboard, PDF) – ohne Hardware und ohne fest
 * einprogrammierte Berichtsdaten (Zufallswerte je Klick).
 */
async function runBes3Demo() {
  const data = bes3NS.bes3CreateDemoData(true);
  const mock = new bes3NS.Bes3MockTransport(data, bes3LogHook);
  const engine = new bes3NS.Bes3Engine(mock, bes3LogHook);
  const btn = document.getElementById("btnDemoFrames");
  try {
    if (btn) btn.disabled = true;
    await mock.open();
    appendLog("SYS", "Demo-Daten simulieren: Zufallswerte laufen über die echte BES3-Protokoll-Pipeline …");
    const result = await engine.readDashboard();
    applyBes3Result(result);
    appendLog("SYS", "Demo geladen – Dashboard, Diagramme, Verlauf und PDF-Export zeigen jetzt Testwerte.");
  } catch (err) {
    appendLog("ERR", "Demo fehlgeschlagen: " + (err && err.message ? err.message : err));
  } finally {
    if (btn) btn.disabled = false;
    try {
      await mock.close();
    } catch (_) {}
  }
}

/**
 * BES3-Ergebnis in das bestehende Datenmodell übernehmen:
 * report (Tab 1–3), statistics (Tab 2), diagState (Live-Diagnose) und
 * Akku-Verlauf – inkl. Protobuf-Skalierungen (normFactor) und zigzag.
 */
function applyBes3Result(res) {
  const b = diagState.battery;
  const s = diagState.system;
  const r = appState.report;
  const st = r.statistics;
  let touchedReport = false;
  const v = res.battery || {};
  const d = res.drive || {};

  // ---- Akku (Slot 1) ----
  if (v.soh != null) { b.soh = v.soh; r.overview.batterySohPercent = Math.round(v.soh); touchedReport = true; }
  if (v.soc != null) { b.soc = v.soc; r.overview.batterySocPercent = Math.round(v.soc); touchedReport = true; }
  if (v.cycles != null) {
    b.cycles = Math.round(v.cycles * 10) / 10; // z. B. 458 → 45,8 Zyklen
    r.overview.chargeCycles = b.cycles;
    touchedReport = true;
  }
  if (v.voltage != null) { b.voltage = v.voltage; r.overview.voltageV = fmtDe(v.voltage, 2); touchedReport = true; }
  if (v.temp != null) b.temp = v.temp;
  if (v.remainWh != null) b.remainWh = v.remainWh;
  if (v.capacityAh != null) { b.capacityAh = v.capacityAh; b.designAh = v.capacityAh; }
  if (v.fullChargeWh != null) b.fullChargeWh = v.fullChargeWh;
  b.designWh = bes3NS.bes3DeriveDesignWh(v.product, v.capacityAh); // Modellname ("PowerTube 750") oder Ah × 36,28
  if (v.deliveredWh != null) b.deliveredWh = v.deliveredWh;
  if (v.serial) b.serial = v.serial;
  if (v.sw) b.sw = v.sw;
  if (v.hw) b.hw = v.hw;
  if (v.part) b.part = v.part;
  if (v.product) b.product = v.product;

  // ---- Antrieb / System ----
  if (d.odometerM != null) {
    s.totalKm = Math.round(d.odometerM / 10) / 100;
    r.overview.totalDistanceKm = s.totalKm;
    st.totalDistanceKm = s.totalKm;
    touchedReport = true;
  }
  if (d.powerOnH != null) { s.rideMin = d.powerOnH * 60; st.totalHours = d.powerOnH; touchedReport = true; }
  if (d.supportH != null) { s.assistMin = d.supportH * 60; st.activeHours = d.supportH; touchedReport = true; }
  if (d.wheelMm != null) s.wheelMm = Math.round(d.wheelMm);
  if (d.serial) s.serial = d.serial;
  if (d.sw) s.fw = d.sw;
  if (d.hw) s.hw = d.hw;
  if (d.productLine) { r.bike.productLine = d.productLine; touchedReport = true; }
  if (d.brand) { r.bike.brand = d.brand; touchedReport = true; }
  if (d.model) { r.bike.model = d.model; touchedReport = true; }
  if (d.bikeId) { r.bike.ebikeId = d.bikeId; touchedReport = true; }
  if (d.keyLock) { r.bike.batteryLockNumber = d.keyLock; touchedReport = true; }
  if (d.maxAssistKmh != null) { r.bike.maxSupportSpeed = Math.round(d.maxAssistKmh); touchedReport = true; }
  if ((d.sw || v.sw) && !r.overview.softwareVersion) {
    r.overview.softwareVersion = `Antrieb FW v${d.sw || "?"} · Akku FW v${v.sw || "?"}`;
    touchedReport = true;
  }

  // ---- Service-Termin (verbleibendes Intervall / Schwelle) ----
  if (res.serviceDue && res.serviceDue.odometerM != null && d.odometerM != null) {
    const thresholdKm = Math.round(res.serviceDue.odometerM / 10) / 100;
    const remainingKm = Math.max(0, Math.round((res.serviceDue.odometerM - d.odometerM) / 10) / 100);
    r.overview.serviceIntervalKm = remainingKm;
    diagState.service = {
      thresholdKm,
      remainingKm,
      exceeded: remainingKm <= 0 && thresholdKm > 0
    };
    touchedReport = true;
  }

  // ---- Modus-Statistiken (Tab 2) ----
  if (res.modes && res.modes.length) {
    const dist = {};
    const energy = {};
    for (const m of MODE_META) { dist[m.key] = 0; energy[m.key] = 0; }
    let any = false;
    for (const m of res.modes) {
      if (m.distanceM == null) continue;
      any = true;
      const key = bes3NS.bes3ModeKey(m.name);
      dist[key] += m.distanceM / 1000;
      energy[key] += m.energyWh || 0;
    }
    if (any) {
      st.distanceByModeKm = {};
      st.energyByModeKwh = {};
      st.avgConsumptionByModeWhKm = {};
      let sumKm = 0;
      let sumWh = 0;
      for (const m of MODE_META) {
        const km = Math.round(dist[m.key] * 100) / 100;
        const wh = Math.round(energy[m.key] * 100) / 100;
        st.distanceByModeKm[m.key] = km;
        st.energyByModeKwh[m.key] = Math.round(wh / 10) / 100;
        st.avgConsumptionByModeWhKm[m.key] = km > 0 ? Math.round((wh / km) * 100) / 100 : 0;
        sumKm += km;
        sumWh += wh;
      }
      st.modeEnergyKwh = Math.round(sumWh / 10) / 100;
      st.driveEnergyKwh = st.modeEnergyKwh; // Modus-Energie = Antriebsenergie
      if (sumKm > 0) st.avgConsumptionWhKm = Math.round((sumWh / sumKm) * 100) / 100;
      touchedReport = true;
    }
  }

  // ---- Fehlerspeicher nach Schweregrad trennen ----
  // ERROR/CRITICAL_ERROR = Störung, WARNING = Warnung, INFO = Hinweis
  // (z. B. Bedieneinheiten-Meldungen wie 530007 zählen NICHT als Störung).
  const issues = res.issues || [];
  const toEntry = (iss) => ({
    code: iss.code != null ? iss.code : (iss.issueId != null ? bes3NS.bes3FormatIssueId(iss.issueId) : "–"),
    text: iss.text || ("Code " + (iss.code != null ? iss.code : (iss.issueId != null ? bes3NS.bes3FormatIssueId(iss.issueId) : "–"))),
    severity: iss.severity || "INFO",
    component: iss.component || null,
    src:
      (iss.component ? iss.component : "") +
      (iss.timestamp ? " · " + fmtDateTime(new Date(iss.timestamp * 1000).toISOString()) : "") +
      (iss.activationCount ? ` · ${iss.activationCount}× aufgetreten` : "")
  });
  const errActive = issues
    .filter((i) => i.severity === "ERROR" || i.severity === "CRITICAL_ERROR")
    .map(toEntry);
  const errWarn = issues
    .filter((i) => i.severity === "WARNING")
    .map(toEntry);
  const errInfo = issues
    .filter((i) => i.severity === "INFO")
    .map(toEntry);
  diagState.errors = { active: errActive, warnings: errWarn, infos: errInfo, historic: [] };
  r.overview.errorSummary = [
    errActive.length ? errActive.length + " aktiv" : null,
    errWarn.length ? errWarn.length + " Warn." : null,
    errInfo.length ? errInfo.length + " Info" : null
  ].filter(Boolean).join(" · ") || "Fehlerspeicher leer";
  r.overview.generalStatus = errActive.length > 0
    ? `Störung: ${errActive.map((e) => e.code).join(", ")}`
    : "Alles in Ordnung";
  touchedReport = true;

  diagState.lastUpdate = new Date();
  appState.bes3 = res; // Rohdaten für den JSON-Export

  // DOM-Teil nur im Browser (unter Node läuft das mit Stub in domsmoke.cjs)
  if (typeof document !== "undefined") {
    if (touchedReport) {
      saveReportState();
      renderAll();
    }
    renderDiag();
    maybeAutoSaveHistory();
  }
}

/** JSON-Backup (Report + Diagnose + BES3-Rohwerte + Verlauf + Session-Log). */
function exportSessionJson() {
  const payload = {
    exportedAt: nowIso(),
    appVersion: APP_VERSION,
    report: appState.report,
    diag: {
      battery: diagState.battery,
      system: diagState.system,
      errors: diagState.errors
    },
    bes3: appState.bes3 || null, // echte BES3-Auslesung (Adressen, Hex, Modi, Issues)
    history: appState.history,
    protocol: PROTOCOL_MAP,
    usbLog: appState.usb.sessionLog
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `eBike-Diagnose-${appState.report.bike.ebikeId || "ohne-ID"}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  appendLog("SYS", "JSON-Backup heruntergeladen (inkl. BES3-Rohwerte und usbLog für den RE-Assistenten).");
}

// ============ 16. RE-ASSISTENT-UI & PROTOKOLL-EDITOR-UI ====================

let reLastResult = null;

async function copyToClipboard(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (_) {}
  // Fallback für ältere Browser / nicht-HTTPS
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch (_) {
    return false;
  }
}

/** Snippet zum Einfügen in die PROTOCOL_MAP für einen RE-Treffer erzeugen. */
function reSnippet(hit) {
  const key = "ref" + String(hit.ref).replace(/[^0-9a-zA-Z_]/g, "");
  return `${key}: { off: ${hit.off}, type: "${hit.type}", endian: "${hit.endian}", scale: ${hit.scale}, unit: "" }, // Wert: ${hit.value} (${hit.label})`;
}

function runReAnalysis() {
  const inputEl = document.getElementById("reInput");
  const refsEl = document.getElementById("reRefs");
  const summaryEl = document.getElementById("reSummary");
  const tbody = document.getElementById("reResultsBody");
  const stringsEl = document.getElementById("reStrings");
  if (!inputEl || !tbody) return;

  const input = inputEl.value.trim();
  if (!input) {
    summaryEl.textContent = "Bitte Hex-Log oder JSON-Session einfügen.";
    return;
  }
  const refs = parseReferenceValues(refsEl ? refsEl.value : "");
  if (!refs.length) {
    summaryEl.textContent = "Bitte Referenzwerte angeben (z. B. „82, 48, 2.840, 625“).";
    return;
  }

  const opts = {
    includeTx: !!(document.getElementById("chkReTx") && document.getElementById("chkReTx").checked),
    includeSigned: !!(document.getElementById("chkReSigned") && document.getElementById("chkReSigned").checked),
    tolerance: Number((document.getElementById("inpReTol") || {}).value) || 0
  };

  const result = runReferenceSearch(input, refs, opts);
  reLastResult = result;

  // Zusammenfassung
  const refsWithHits = new Set(result.hits.map((h) => h.ref));
  summaryEl.innerHTML =
    `Quelle: ${result.source === "json" ? "JSON-Session" : "Hex-Text"} · ` +
    `${result.blobs.length} Zeilen/Pakete · ${result.frames.length} Frames rekonstruiert (${result.searchMode === "frames" ? "Payload-Offsets" : "Zeilen-Offsets"}) · ` +
    `${refs.length} Referenzwerte → ${refsWithHits.size} mit Treffern · ${result.hits.length} Treffer` +
    (result.truncated ? " (gekürzt)" : "");

  // Treffer-Tabelle
  if (!result.hits.length) {
    tbody.innerHTML = `<tr><td colspan="7" style="color:var(--muted)">Keine Treffer. Protokoll-Konfiguration (Modus/Sync/Prüfsumme) oder Referenzwerte prüfen.</td></tr>`;
  } else {
    tbody.innerHTML = result.hits
      .map((h, i) => `<tr>
        <td class="num">${fmtNum(h.ref)}</td>
        <td class="num mono">${fmtNum(h.value)}</td>
        <td class="mono">${h.type}${h.endian === "be" ? "·BE" : "·LE"} ×${h.scale}</td>
        <td class="mono">${h.rawHex}</td>
        <td>${esc(h.label)}${h.cmdHex ? ` <span class="re-hit-cmd">${h.cmdHex}</span>` : ""}</td>
        <td class="num mono">+${h.off}${h.isFrame ? ` (abs ${h.absOff})` : ""}</td>
        <td><button class="small" data-copy-idx="${i}">Snippet</button></td>
      </tr>`)
      .join("");
  }

  // ASCII-Kandidaten (Seriennummern)
  if (stringsEl) {
    stringsEl.innerHTML = result.strings.length
      ? result.strings.slice(0, 30).map((s) => `<div><span class="str-hit">${esc(s.text)}</span> <span style="color:var(--muted)">@ ${esc(s.label)} +${s.off}</span></div>`).join("")
      : `<span style="color:var(--muted)">Keine ASCII-Kandidaten ≥ 6 Zeichen.</span>`;
  }

  appendLog("SYS", `RE-Assistent: ${result.hits.length} Offsets für ${refs.length} Referenzwerte gefunden.`);
}

function renderReResultsDelegation() {
  const tbody = document.getElementById("reResultsBody");
  if (!tbody) return;
  tbody.addEventListener("click", async (ev) => {
    const btn = ev.target.closest("button[data-copy-idx]");
    if (!btn || !reLastResult) return;
    const hit = reLastResult.hits[Number(btn.dataset.copyIdx)];
    if (!hit) return;
    const ok = await copyToClipboard(reSnippet(hit));
    const old = btn.textContent;
    btn.textContent = ok ? "✓ kopiert" : "✗ Fehler";
    setTimeout(() => { btn.textContent = old; }, 1500);
  });
}

// ---- Protokoll-Konfiguration (Frame-Format) ----

function refreshProtocolInputs() {
  const f = PROTOCOL_MAP.frame;
  const setSel = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
  const setNum = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
  setSel("selFrameMode", f.mode);
  setSel("selChecksum", f.checksum);
  setSel("selLenUnit", f.lenUnit);
  setSel("selCsumStart", f.checksumStart);
  setNum("inpCmdOffset", f.cmdOffset);
  setNum("inpLenOffset", f.lenOffset);
  setNum("inpLenSize", f.lenSize);
  setNum("inpLenBias", f.lenBias);
  setNum("inpMaxFrame", f.maxFrame);
  const syncEl = document.getElementById("inpSyncHex");
  if (syncEl) syncEl.value = bytesToHex(new Uint8Array(f.syncBytes || []));
}

function applyProtocolConfigFromUi() {
  const f = PROTOCOL_MAP.frame;
  const val = (id, def) => {
    const el = document.getElementById(id);
    const n = el ? Number(el.value) : NaN;
    return Number.isFinite(n) ? n : def;
  };
  f.mode = (document.getElementById("selFrameMode") || {}).value || f.mode;
  f.checksum = (document.getElementById("selChecksum") || {}).value || f.checksum;
  f.lenUnit = (document.getElementById("selLenUnit") || {}).value || f.lenUnit;
  f.checksumStart = (document.getElementById("selCsumStart") || {}).value || f.checksumStart;
  f.cmdOffset = clamp(val("inpCmdOffset", 2), 0, 8);
  f.lenOffset = clamp(val("inpLenOffset", 3), 0, 8);
  f.lenSize = clamp(val("inpLenSize", 1), 1, 4);
  f.lenBias = val("inpLenBias", 0);
  f.maxFrame = clamp(val("inpMaxFrame", 512), 32, 4096);
  const syncHex = (document.getElementById("inpSyncHex") || {}).value || "";
  const syncBytes = parseHexString(syncHex);
  f.syncBytes = syncBytes ? Array.from(syncBytes) : [];
  if (f.mode === "framed" && f.syncBytes.length === 0) {
    // ohne Sync geht Framed-Modus nicht sinnvoll → cmd muss bei 0 liegen
    if (f.cmdOffset < 1) f.cmdOffset = 0;
  }
  saveProtocolMap();
  assembler = new FrameAssembler(f);
  refreshProtocolInputs();
  appendLog("SYS", `Protokoll übernommen: Modus ${f.mode}, Prüfsumme ${f.checksum}, Sync ${bytesToHex(new Uint8Array(f.syncBytes)) || "–"}.`);
}

function saveProtocolMap() {
  storageSet(PROTOCOL_STORAGE_KEY, JSON.stringify(PROTOCOL_MAP));
}

function loadProtocolOverrides() {
  const rawMap = storageGet(PROTOCOL_STORAGE_KEY);
  if (rawMap) {
    try {
      PROTOCOL_MAP = normalizeProtocolMap(JSON.parse(rawMap));
    } catch (_) {}
  }
  const rawErr = storageGet(ERROR_TEXTS_STORAGE_KEY);
  if (rawErr) {
    try {
      const custom = JSON.parse(rawErr);
      if (custom && typeof custom === "object") {
        ERROR_TEXTS = Object.assign({}, DEFAULT_ERROR_TEXTS, custom);
      }
    } catch (_) {}
  }
  assembler = new FrameAssembler(PROTOCOL_MAP.frame);
}

function resetProtocolMap() {
  storageRemove(PROTOCOL_STORAGE_KEY);
  storageRemove(ERROR_TEXTS_STORAGE_KEY);
  PROTOCOL_MAP = normalizeProtocolMap(null);
  ERROR_TEXTS = Object.assign({}, DEFAULT_ERROR_TEXTS);
  assembler = new FrameAssembler(PROTOCOL_MAP.frame);
  refreshProtocolInputs();
  appendLog("SYS", "Protokoll-Konfiguration auf Werkseinstellungen zurückgesetzt.");
}

// ---- Protokoll-JSON-Dialog ----

function openProtoDialog() {
  const dlg = document.getElementById("protoDialog");
  if (!dlg) return;
  const mapEl = document.getElementById("protoMapJson");
  const errEl = document.getElementById("protoErrJson");
  const msgEl = document.getElementById("protoDialogMsg");
  if (mapEl) mapEl.value = JSON.stringify(PROTOCOL_MAP, null, 2);
  if (errEl) errEl.value = JSON.stringify(
    Object.fromEntries(Object.entries(ERROR_TEXTS).filter(([k]) => !(k in DEFAULT_ERROR_TEXTS) || ERROR_TEXTS[k] !== DEFAULT_ERROR_TEXTS[k])),
    null,
    2
  );
  if (msgEl) msgEl.textContent = "";
  dlg.showModal();
}

function saveProtoJson() {
  const msgEl = document.getElementById("protoDialogMsg");
  try {
    const mapEl = document.getElementById("protoMapJson");
    const errEl = document.getElementById("protoErrJson");
    if (mapEl && mapEl.value.trim()) {
      const parsed = JSON.parse(mapEl.value);
      if (!parsed || typeof parsed !== "object" || !parsed.commands) {
        throw new Error("PROTOCOL_MAP braucht mindestens { frame: {...}, commands: {...} }.");
      }
      PROTOCOL_MAP = normalizeProtocolMap(parsed);
    }
    if (errEl && errEl.value.trim()) {
      const errParsed = JSON.parse(errEl.value);
      if (errParsed && typeof errParsed !== "object") throw new Error('Fehlercode-Texte müssen ein Objekt wie { "503": "Text" } sein.');
      ERROR_TEXTS = Object.assign({}, DEFAULT_ERROR_TEXTS, errParsed);
      storageSet(ERROR_TEXTS_STORAGE_KEY, JSON.stringify(errParsed));
    } else if (errEl) {
      storageRemove(ERROR_TEXTS_STORAGE_KEY);
      ERROR_TEXTS = Object.assign({}, DEFAULT_ERROR_TEXTS);
    }
    saveProtocolMap();
    assembler = new FrameAssembler(PROTOCOL_MAP.frame);
    refreshProtocolInputs();
    renderDiag();
    if (msgEl) msgEl.textContent = "✓ Gespeichert.";
    appendLog("SYS", "PROTOCOL_MAP/Fehlercode-Texte aus JSON übernommen.");
  } catch (err) {
    if (msgEl) msgEl.textContent = "✗ " + err.message;
  }
}

// ==================== 17. TABS, MODALS, INIT ===============================

function switchTab(tabId) {
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === tabId);
  });
  document.querySelectorAll(".tab-panel").forEach((panel) => {
    panel.classList.toggle("active", panel.id === tabId);
  });
}

function bindTabs() {
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });
  document.getElementById("btnStatusPill").addEventListener("click", () => {
    switchTab("tabUsb");
  });
}

function bindEditModal() {
  const editDialog = document.getElementById("editDialog");
  if (!editDialog) return;

  function openEditModal() {
    const r = appState.report;
    document.getElementById("inpBrand").value = r.bike.brand;
    document.getElementById("inpModel").value = r.bike.model;
    document.getElementById("inpDistance").value = r.overview.totalDistanceKm;
    document.getElementById("inpService").value = r.overview.serviceIntervalKm;
    document.getElementById("inpSoc").value = r.overview.batterySocPercent;
    document.getElementById("inpSoh").value = r.batterySohPercent ?? "";
    document.getElementById("inpCycles").value = r.overview.chargeCycles ?? "";
    document.getElementById("inpSoftware").value = r.overview.softwareVersion;
    document.getElementById("inpErrors").value = r.overview.errorSummary;
    editDialog.showModal();
  }

  document.getElementById("btnOpenEdit").addEventListener("click", openEditModal);
  document.getElementById("btnCloseModal").addEventListener("click", () => editDialog.close());
  document.getElementById("btnCancelModal").addEventListener("click", () => editDialog.close());

  document.getElementById("editForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const r = appState.report;
    r.bike.brand = document.getElementById("inpBrand").value.trim();
    r.bike.model = document.getElementById("inpModel").value.trim();

    const dist = parseFloat(document.getElementById("inpDistance").value);
    if (!Number.isNaN(dist)) {
      r.overview.totalDistanceKm = dist;
      r.statistics.totalDistanceKm = dist;
    }

    const srv = parseFloat(document.getElementById("inpService").value);
    if (!Number.isNaN(srv)) r.overview.serviceIntervalKm = srv;

    const soc = parseInt(document.getElementById("inpSoc").value, 10);
    if (!Number.isNaN(soc)) r.overview.batterySocPercent = soc;

    const sohRaw = document.getElementById("inpSoh").value.trim();
    r.overview.batterySohPercent = sohRaw === "" ? null : parseInt(sohRaw, 10);

    const cycRaw = document.getElementById("inpCycles").value.trim();
    r.overview.chargeCycles = cycRaw === "" ? null : parseInt(cycRaw, 10);

    r.overview.softwareVersion = document.getElementById("inpSoftware").value.trim();
    r.overview.errorSummary = document.getElementById("inpErrors").value.trim();

    saveReportState();
    renderAll();
    editDialog.close();
    appendLog("SYS", "Berichtswerte gespeichert.");
  });
}

function bindUsb() {
  document.getElementById("btnConnect").addEventListener("click", connectUsb);
  document.getElementById("btnConnectQuick").addEventListener("click", connectUsb);
  document.getElementById("btnDisconnect").addEventListener("click", () => disconnectUsb(false));

  document.getElementById("btnPoll").addEventListener("click", runBes3Diagnosis);
  const btnPollAll = document.getElementById("btnPollAll");
  if (btnPollAll) btnPollAll.addEventListener("click", runBes3Diagnosis);

  document.getElementById("btnResetReport").addEventListener("click", resetAllData);
  const btnResetAll = document.getElementById("btnResetAll");
  if (btnResetAll) btnResetAll.addEventListener("click", resetAllData);

  document.getElementById("btnClearLog").addEventListener("click", () => {
    document.getElementById("logBox").innerHTML = "";
    appState.usb.sessionLog = [];
  });

  document.getElementById("hexForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const bytes = parseHexString(document.getElementById("hexInput").value);
    if (!bytes) {
      appendLog("ERR", "Ungültiger Hex-String (paarweise Hex-Zeichen eingeben).");
      return;
    }
    await sendUsbBytes(bytes, "Manueller Befehl");
  });

  document.getElementById("btnExportJson").addEventListener("click", exportSessionJson);
  const btnDemo = document.getElementById("btnDemoFrames");
  if (btnDemo) btnDemo.addEventListener("click", runBes3Demo);

  if ("usb" in navigator) {
    navigator.usb.addEventListener("disconnect", (ev) => {
      if (appState.usb.device && ev.device === appState.usb.device) {
        appendLog("ERR", "USB-Verbindung getrennt.");
        disconnectUsb(true);
      }
    });
  } else {
    document.getElementById("webusbWarning").style.display = "block";
    document.getElementById("btnConnect").disabled = true;
  }
}

function bindDiagAndHistory() {
  const btnHistSave = document.getElementById("btnHistSave");
  if (btnHistSave) btnHistSave.addEventListener("click", () => addHistoryMeasurement("manuell"));
  const btnHistCsv = document.getElementById("btnHistCsv");
  if (btnHistCsv) btnHistCsv.addEventListener("click", exportHistoryCsv);
  const btnHistClear = document.getElementById("btnHistClear");
  if (btnHistClear) btnHistClear.addEventListener("click", clearAllHistory);
  const selHist = document.getElementById("histSerial");
  if (selHist) selHist.addEventListener("change", renderHistory);
  const histTable = document.getElementById("histTableBody");
  if (histTable) {
    histTable.addEventListener("click", (ev) => {
      const btn = ev.target.closest("button[data-del]");
      if (btn) deleteHistoryEntry(btn.dataset.del);
    });
  }
}

function bindReAndProto() {
  const btnReRun = document.getElementById("btnReRun");
  if (btnReRun) btnReRun.addEventListener("click", runReAnalysis);
  const btnReClear = document.getElementById("btnReClear");
  if (btnReClear) {
    btnReClear.addEventListener("click", () => {
      document.getElementById("reInput").value = "";
      document.getElementById("reResultsBody").innerHTML = "";
      document.getElementById("reSummary").textContent = "";
      document.getElementById("reStrings").innerHTML = "";
      reLastResult = null;
    });
  }
  renderReResultsDelegation();

  const btnProtoApply = document.getElementById("btnProtoApply");
  if (btnProtoApply) btnProtoApply.addEventListener("click", applyProtocolConfigFromUi);
  const btnProtoJson = document.getElementById("btnProtoJson");
  if (btnProtoJson) btnProtoJson.addEventListener("click", openProtoDialog);
  const btnProtoReset = document.getElementById("btnProtoReset");
  if (btnProtoReset) btnProtoReset.addEventListener("click", resetProtocolMap);

  const protoDialog = document.getElementById("protoDialog");
  if (protoDialog) {
    document.getElementById("btnProtoClose").addEventListener("click", () => protoDialog.close());
    document.getElementById("btnProtoSaveJson").addEventListener("click", saveProtoJson);
  }
}

function bindWorkshop() {
  // Werkstatt-/Notiz-Felder → report.dealer / report.notes (localStorage)
  const fields = [
    ["inpWsName", "dealer", "name"],
    ["inpWsStreet", "dealer", "street"],
    ["inpWsCity", "dealer", "zipCity"],
    ["inpWsNumber", "dealer", "dealerNumber"],
    ["inpWsPhone", "dealer", "phone"],
    ["inpWsEmail", "dealer", "email"]
  ];
  for (const [id, group, key] of fields) {
    const el = document.getElementById(id);
    if (!el) continue;
    el.addEventListener("input", () => {
      appState.report[group][key] = el.value.trim();
      saveReportState();
    });
  }
  const notesEl = document.getElementById("inpNotes");
  if (notesEl) {
    notesEl.addEventListener("input", () => {
      appState.report.notes = notesEl.value;
      saveReportState();
    });
  }
}

function bindPrint() {
  const btnPrintTop = document.getElementById("btnPrintTop");
  if (btnPrintTop) btnPrintTop.addEventListener("click", printReportNow);
  const btnPrintReport = document.getElementById("btnPrintReport");
  if (btnPrintReport) btnPrintReport.addEventListener("click", printReportNow);
  const btnDownloadPdf = document.getElementById("btnDownloadPdf");
  if (btnDownloadPdf) btnDownloadPdf.addEventListener("click", downloadReportPdf);
  window.addEventListener("beforeprint", buildPrintReport);
}

function initBrowser() {
  loadProtocolOverrides();
  bindTabs();
  bindEditModal();
  bindUsb();
  bindDiagAndHistory();
  bindReAndProto();
  bindWorkshop();
  bindPrint();

  renderAll();
  renderDiag();
  renderHistory();
  refreshProtocolInputs();

  appendLog(
    "SYS",
    `App bereit (v${APP_VERSION}) – neutraler Grundzustand, keine festen Berichtsdaten. ` +
    `Per WebUSB auslesen, „Demo-Daten simulieren“ testen oder Werte manuell erfassen. ` +
    `Protokoll: Modus ${PROTOCOL_MAP.frame.mode} · Prüfsumme ${PROTOCOL_MAP.frame.checksum}.`
  );
}

// ---- Browser-Start ----
if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initBrowser);
  } else {
    initBrowser();
  }
}

// ---- Node-/Test-Export (Abschnitte 1–9 sind DOM-frei) ----
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    toHexByte,
    bytesToHex,
    parseHexString,
    fmtDe,
    fmtVal,
    DEFAULT_PROTOCOL_MAP,
    DEFAULT_ERROR_TEXTS,
    errorText,
    normalizeProtocolMap,
    cmdKey,
    checksumValue,
    checksumSize,
    RingBuffer,
    FrameAssembler,
    buildFrame,
    parseBoschFrame,
    decodeInt,
    decodeField,
    buildDemoPayloads,
    parseReferenceValues,
    collectHexBlobs,
    runReferenceSearch,
    findAsciiStrings,
    // Berichts-Datenmodell & Demo-Pipeline (DOM-frei testbar)
    getDefaultReport,
    applyDecodedFrame,
    applyBes3Result,
    buildBoschPdfBytes,
    resetDiagState,
    appState
  };
}
