"use strict";
/* =========================================================================
   bes3.js – ECHTE Bosch Smart System (BES3) Kommunikations- & Parser-Logik
   -------------------------------------------------------------------------
   Grundlage (mit Genehmigung der Lizenzen übernommen bzw. adaptiert):
   • github.com/pogo787/bes3-workshop – Anwendung/Engine/Transport (MIT)
   • github.com/rweijnen/bosch-bes3-reader – Protokollkern, Adressdaten
     (Code MIT; Adress-Registry als Forschungsdaten CC BY 4.0 –
      Namensnennung erfolgt hiermit; Details: LICENSE/LICENSE-DATA der
      Quellprojekte).

   Protokoll-Überblick (siehe docs/protocol-notes.md des Referenzprojekts):
   • USB: VID 0x108C, PIDs 448/452/454/462, Interface 0, Bulk EP 3 (IN)
     und 4 (OUT). Vor der ersten Kommunikation muss die USB↔MCSP-Bridge
     per Vendor-Control-Transfers initialisiert werden (0x01, 0x00, 0x43,
     0x23, 0x41, 0x21 – 0x43/0x23 mit 9-Byte-Konfiguration) und ein
     MCSP-Handshake (0x10-Frames) durchlaufen sein.
   • Jede Nachricht läuft als MCSP-„0x30-Block“:
       [0x30][len][srcHi][srcLo][dstHi][dstLo][(type<<4)|seq][payload…]
     – Anfragen: src = 0x0E10 (eigene Knotenadresse), dst = Zieladresse
       mit MSB gesetzt (implizit SUCCESS), type = READ(0)/RPC(4)…
     – Antworten: src = Zieladresse, dst = 0x0E10 (bei Fehlern ohne
       dst-MSB und mit explizitem Statusbyte), type = Antworttyp.
     – KEINE Prüfsumme: Integrität ergibt sich aus Längenfeld + Protobuf.
   • Werte sind Protobuf: Feld 1 (varint bei numerischen Typen mit
     Normierungsfaktor, length-delimited bei Strings), zigzag-codiert
     bei signed.
   • Fehlerspeicher: RPC EXECUTE_INFORMATION_MANAGER_COMMAND_BOSCH mit
     GET_ISSUE_COUNT(4) / READ_ISSUE_BY_NUMBER(5).
   • Modus-Statistiken: RPC GET_ASSIST_MODE_STATISTICS(ConfigId) →
     AssistModeStatisticsNullable { distance (m), consumedEnergy }.

   Diese Datei ist DOM-frei (außer Bes3WebUsbTransport, das navigator.usb
   verwendet) und läuft unverändert im Browser und unter Node (selftest).
   ========================================================================= */

// ============================ 1. KONSTANTEN ================================
const BES3_VENDOR_ID = 0x108c;                 // Bosch
const BES3_PRODUCT_IDS = [448, 452, 454, 462]; // Smart System Controller-PIDs
const BES3_HOST_ADDRESS = 0x0e10;              // eigene MessageBus-Knotenadresse
const BES3_BLOCK_OP = 0x30;                    // MCSP-Block-Read/Write-Opcode
const BES3_EP_IN = 3;                          // Bulk-IN-Endpoint
const BES3_EP_OUT = 4;                         // Bulk-OUT-Endpoint
const BES3_KEEPALIVE_ADDR = 8454;              // RemoteControl.RESET_INACTIVITY_SHUTDOWN_TIMER

const Bes3MessageType = {
  READ: 0,
  READ_RESPONSE: 1,
  WRITE: 2,
  WRITE_RESPONSE: 3,
  RPC: 4,
  RPC_RESPONSE: 5,
  SUBSCRIBE: 6,
  SUBSCRIBE_RESPONSE: 7,
  UNSUBSCRIBE: 8,
  UNSUBSCRIBE_RESPONSE: 9
};

const BES3_STATUS_CODES = {
  0: "SUCCESS",
  1: "OVERLOADED",
  2: "NO_ROUTE_FOUND",
  3: "NOT_READY",
  4: "UNSUPPORTED",
  6: "DENIED",
  7: "INVALID_VALUE",
  8: "MALFORMED",
  9: "TIMEOUT",
  10: "TOO_LARGE"
};

function bes3StatusCodeName(byte) {
  return BES3_STATUS_CODES[byte] || `UNKNOWN_ERROR(${byte})`;
}

// ============================ 2. UTILITIES =================================
function bes3Sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function bes3EncodeVarint(n) {
  const bytes = [];
  let v = n >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v > 0) b |= 0x80;
    bytes.push(b);
  } while (v > 0);
  return bytes;
}

function bes3ZigzagEncode(n) {
  return n >= 0 ? n * 2 : -n * 2 - 1;
}

function bes3ZigzagDecode(n) {
  return n % 2 === 0 ? n / 2 : -(n + 1) / 2;
}

function bes3ToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(" ");
}

function bes3HexToBytes(hex) {
  const cleaned = String(hex || "").replace(/[^0-9a-fA-F]/g, "");
  if (cleaned.length === 0 || cleaned.length % 2 !== 0) return null;
  const out = new Uint8Array(cleaned.length / 2);
  for (let i = 0; i < cleaned.length; i += 2) out[i / 2] = parseInt(cleaned.substr(i, 2), 16);
  return out;
}

// ============================ 3. MCSP-FRAMES ===============================

/**
 * MessageBus-Frame im MCSP-0x30-Block aufbauen.
 * Anfragen setzen das Ziel-MSB (implizit SUCCESS) und tragen unsere
 * Knotenadresse 0x0E10 als Quelle. KEINE Prüfsumme – Länge genügt.
 */
function bes3BuildFrame(addr, type, seq, payload) {
  const highByte = (addr >> 8) & 0xff;
  const lowByte = addr & 0xff;
  const marker = 0x80 | highByte; // Zieladresse mit MSB (Anfrage-Konvention)
  const typeSeq = ((type & 0x0f) << 4) | (seq & 0x0f);
  const body = [0x0e, 0x10, marker, lowByte, typeSeq, ...(payload || [])];
  if (body.length > 0xff) {
    throw new RangeError(`MCSP-Frame zu lang (${body.length} Bytes > 255)`);
  }
  return Uint8Array.from([BES3_BLOCK_OP, body.length, ...body]);
}

function bes3BuildReadRequestFrame(addr, seq) {
  return bes3BuildFrame(addr, Bes3MessageType.READ, seq);
}

function bes3BuildRpcCallFrameWithArg(addr, seq, argPayload) {
  return bes3BuildFrame(addr, Bes3MessageType.RPC, seq, argPayload);
}

/**
 * Antwort-Frame parsen (READ_RESPONSE/RPC_RESPONSE …) oder null, wenn es
 * keine an uns gerichtete MessageBus-Antwort ist (z. B. Notify/Push).
 */
function bes3ParseReadResponseFrame(bytes) {
  if (!bytes || bytes.length < 2 || bytes[0] !== BES3_BLOCK_OP) return null;
  const len = bytes[1];
  if (bytes.length < 2 + len) return null;
  const body = bytes.slice(2, 2 + len);
  if (body.length < 5) return null;

  const srcHigh = body[0];
  const srcLow = body[1];
  const destHigh = body[2];
  const typeSeq = body[4];

  if (srcHigh & 0x80) return null; // Quell-MSB gesetzt = NotifyMessage (andere Form)
  if ((destHigh & 0x7f) !== ((BES3_HOST_ADDRESS >> 8) & 0x7f)) return null; // nicht an uns

  const destMsbSet = !!(destHigh & 0x80);
  const type = (typeSeq >> 4) & 0x0f;
  const seq = typeSeq & 0x0f;

  let statusByte = 0; // SUCCESS, implizit
  let payloadStart = 5;
  if (!destMsbSet) {
    // Explizites Statusbyte ist Pflicht, wenn das Ziel-MSB klar ist.
    if (body.length < 6) return null;
    statusByte = body[5];
    payloadStart = 6;
  }

  return {
    addrHigh: srcHigh & 0x7f,
    addrLow: srcLow,
    type,
    seq,
    status: statusByte,
    statusName: bes3StatusCodeName(statusByte),
    ok: statusByte === 0,
    payload: body.slice(payloadStart)
  };
}

/** Unverlangte Notify/Push-Frames erkennen (Quell-MSB gesetzt, keine Kopfzeile). */
function bes3ParseNotifyMessage(bytes) {
  if (!bytes || bytes.length < 2 || bytes[0] !== BES3_BLOCK_OP) return null;
  const len = bytes[1];
  if (bytes.length < 2 + len) return null;
  const body = bytes.slice(2, 2 + len);
  if (body.length < 2) return null;
  const srcHigh = body[0];
  const srcLow = body[1];
  if (!(srcHigh & 0x80)) return null;
  return { addr: ((srcHigh & 0x7f) << 8) | srcLow, payload: body.slice(2) };
}

// ============================ 4. PROTOBUF ==================================
/** Varint lesen (arithmetisch – sicher über 2^31 hinaus). {value,next}|null */
function bes3ReadVarintAt(bytes, offset) {
  let value = 0;
  let mul = 1;
  let i = offset;
  while (i < bytes.length) {
    const b = bytes[i];
    i += 1;
    value += (b & 0x7f) * mul;
    if (!Number.isSafeInteger(value) || !Number.isSafeInteger(mul)) return null;
    if ((b & 0x80) === 0) return { value, next: i };
    mul *= 0x80;
    if (mul > Number.MAX_SAFE_INTEGER) return null;
  }
  return null;
}

/** Top-Level-Protobuf-Felder (nur varint & length-delimited). */
function bes3ParseFields(bytes) {
  const fields = {};
  let i = 0;
  while (i < bytes.length) {
    const tag = bes3ReadVarintAt(bytes, i);
    if (!tag) break;
    i = tag.next;
    const fieldNum = tag.value >>> 3;
    const wireType = tag.value & 0x7;
    if (wireType === 0) {
      const v = bes3ReadVarintAt(bytes, i);
      if (!v) break;
      fields[fieldNum] = { wireType, value: v.value };
      i = v.next;
    } else if (wireType === 2) {
      const l = bes3ReadVarintAt(bytes, i);
      if (!l || l.value < 0 || l.next + l.value > bytes.length) break;
      fields[fieldNum] = { wireType, value: bytes.slice(l.next, l.next + l.value) };
      i = l.next + l.value;
    } else {
      break;
    }
  }
  return fields;
}

/** Feld-1-Varint (Zahlenwert) – null bei leerem/ungültigem Payload. */
function bes3DecodeField1Varint(payload) {
  if (!payload || payload.length === 0) return null;
  const fields = bes3ParseFields(payload);
  const f1 = fields[1];
  if (!f1 || f1.wireType !== 0) return null;
  return f1.value;
}

/** Feld-1-String (length-delimited, UTF-8). */
function bes3DecodeField1String(payload) {
  if (!payload || payload.length === 0) return null;
  const fields = bes3ParseFields(payload);
  const f1 = fields[1];
  if (!f1 || f1.wireType !== 2) return null;
  return new TextDecoder("utf-8").decode(Uint8Array.from(f1.value));
}

// ============================ 5. DATENPUNKTE ===============================
// Auszug aus der Adress-Registry der Quellprojekte (CC BY 4.0, s. Kopf).
// kind: "string" | "uint" | "norm" (Faktor, optional signed/zigzag) |
//       "stringList" | "configIdList" | "serviceDue" | "speedConfig"

const BES3_READ_PLAN = {
  DriveUnit: {
    probe: 6190, // PRODUCT_NAME – Komponenten-Erkennung
    points: {
      productLine: { addr: 6183, kind: "string", label: "Produktlinie" },
      serial: { addr: 6145, kind: "string", label: "Seriennummer (Antrieb)" },
      part: { addr: 6146, kind: "string", label: "Teilenummer (Antrieb)" },
      hw: { addr: 6148, kind: "string", label: "Hardware-Version (Antrieb)" },
      sw: { addr: 6150, kind: "string", label: "Software-Version (Antrieb)" },
      odometerM: { addr: 6168, kind: "uint", label: "Gesamtstrecke (m)" },
      powerOnH: { addr: 6169, kind: "uint", label: "Gesamtbetriebszeit (h)" },
      supportH: { addr: 6253, kind: "uint", label: "Betriebszeit mit Unterstützung (h)" },
      wheelMm: { addr: 6185, kind: "norm", factor: 10, label: "Radumfang (mm, benutzerdefiniert)" },
      wheelOemMm: { addr: 6184, kind: "norm", factor: 10, label: "Radumfang (mm, OEM)" },
      keyLock: { addr: 6195, kind: "string", label: "Akkuschlossnummer" },
      brand: { addr: 6252, kind: "string", label: "Rahmenhersteller" },
      bikeId: { addr: 6238, kind: "string", label: "eBike-ID" },
      model: { addr: 6261, kind: "string", label: "Modell-ID" },
      speedConfig: { addr: 6269, kind: "speedConfig", label: "Regionale Geschwindigkeitskonfiguration" },
      maxAssistKmh: { addr: 6167, kind: "norm", factor: 100, label: "Max. Unterstützungsgeschwindigkeit" },
      maxLegalKmh: { addr: 6163, kind: "norm", factor: 100, label: "Max. gesetzliche Geschwindigkeit" },
      modeNames: { addr: 6156, kind: "stringList", label: "Unterstützungsmodi (Namen)" },
      activeModes: { addr: 6222, kind: "configIdList", label: "Aktive Unterstützungsmodi (ConfigIds)" }
    }
  },
  Battery: {
    probe: 155, // PRODUCT_NAME
    points: {
      product: { addr: 155, kind: "string", label: "Akku-Produktname" },
      serial: { addr: 129, kind: "string", label: "Akku-Seriennummer" },
      part: { addr: 130, kind: "string", label: "Akku-Teilenummer" },
      hw: { addr: 132, kind: "string", label: "Akku-Hardware-Version" },
      sw: { addr: 134, kind: "string", label: "Akku-Software-Version" },
      soc: { addr: 136, kind: "uint", label: "Ladezustand SoC (%)" },
      // Live-Kalibrierung (E-Bike-Test): 0x008B = Ladezyklen (÷10, z. B.
      // 458 → 45,8), 0x0096 = Akku-Temperatur (÷10, z. B. 129 → 12,9 °C).
      // Die bisherige Zuordnung (139 = Temperatur, 150 = Zyklen) war bei
      // dieser Firmware vertauscht.
      cycles: { addr: 139, kind: "norm", factor: 10, label: "Ladezyklen (0x008B)" },
      temp: { addr: 150, kind: "norm", factor: 10, label: "Akku-Temperatur (°C, 0x0096)" },
      voltage: { addr: 140, kind: "norm", factor: 1000, label: "Akkuspannung (V)" },
      remainWh: { addr: 146, kind: "norm", factor: 10, label: "Verbleibende Energie (Wh, 0x0092)" },
      deliveredWh: { addr: 156, kind: "uint", label: "Gelieferte Energie über Lebensdauer (Wh)" },
      // Live-Kalibrierung: 0x00B4 = Voll-Ladekapazität (÷10, z. B. 7454 →
      // 745,4 Wh) statt Total-Energy; 0x00E2 = Nennkapazität (÷100,
      // z. B. 2067 → 20,67 Ah) statt ganze Ah.
      fullChargeWh: { addr: 180, kind: "norm", factor: 10, label: "Voll-Ladekapazität (Wh, 0x00B4)" },
      soh: { addr: 216, kind: "uint", label: "State of Health (%)" },
      capacityAh: { addr: 226, kind: "norm", factor: 100, label: "Nennkapazität (Ah, 0x00E2)" }
    }
  },
  Battery2: {
    probe: 667, // PRODUCT_NAME (Slot 2 – Adressen = Slot 1 + 512)
    points: {
      product: { addr: 667, kind: "string", label: "Akku 2 Produktname" },
      serial: { addr: 641, kind: "string", label: "Akku 2 Seriennummer" },
      part: { addr: 642, kind: "string", label: "Akku 2 Teilenummer" },
      hw: { addr: 644, kind: "string", label: "Akku 2 Hardware" },
      sw: { addr: 646, kind: "string", label: "Akku 2 Software" },
      soc: { addr: 648, kind: "uint", label: "Akku 2 SoC (%)" },
      // Live-Kalibrierung siehe Battery (Slot 1): Zyklen/Temperatur getauscht,
      // Voll-Ladekapazität ÷10, Nennkapazität ÷100.
      cycles: { addr: 651, kind: "norm", factor: 10, label: "Akku 2 Ladezyklen (0x028B)" },
      temp: { addr: 662, kind: "norm", factor: 10, label: "Akku 2 Temperatur (°C, 0x0296)" },
      voltage: { addr: 652, kind: "norm", factor: 1000, label: "Akku 2 Spannung (V)" },
      remainWh: { addr: 658, kind: "norm", factor: 10, label: "Akku 2 verbleibende Energie (Wh)" },
      fullChargeWh: { addr: 692, kind: "norm", factor: 10, label: "Akku 2 Voll-Ladekapazität (Wh, 0x02B4)" },
      soh: { addr: 728, kind: "uint", label: "Akku 2 SoH (%)" },
      capacityAh: { addr: 738, kind: "norm", factor: 100, label: "Akku 2 Nennkapazität (Ah, 0x02E2)" }
    }
  },
  RemoteControl: {
    probe: 8303, // PRODUCT_NAME
    points: {
      product: { addr: 8303, kind: "string", label: "Bedieneinheit" },
      serviceDue: { addr: 8581, kind: "serviceDue", label: "Service-Termin" }
    }
  }
};

// Fehlerspeicher-RPC (EXECUTE_INFORMATION_MANAGER_COMMAND_BOSCH) je Komponente
const BES3_ISSUE_SCAN = {
  AntiLockBrakeSystem: 2340,
  Battery: 172,
  Battery2: 684,
  ConnectModule: 2583,
  DriveUnit: 4229,
  HeadUnit: 3095,
  RemoteControl: 8488
};

// Weitere Komponenten nur per PRODUCT_NAME ermitteln (für Fehlerspeicher-Scan)
const BES3_PROBE_ONLY = {
  AntiLockBrakeSystem: 2319,
  HeadUnit: 3337,
  ConnectModule: 2835
};

/**
 * Issue-ID als Bosch-Code formatieren: 6-stelliges UPPERCASE-HEX
 * (Referenz bes3-workshop: dezimal 1122304 → "112000",
 *  dezimal 5439495 → "530007").
 */
function bes3FormatIssueId(issueId) {
  if (issueId == null) return null;
  return Number(issueId).toString(16).toUpperCase().padStart(6, "0");
}

/**
 * Leere/genullte Issue-Slots erkennen: Ein Antwort-Payload gilt als Padding,
 * wenn er leer ist, nur aus Null-Bytes besteht oder höchstens ein von Null
 * verschiedenes Byte enthält (typische 24-Null-Byte-Slots ohne echten
 * 8-Byte-Fehlercode). Solche Slots erzeugen sonst „Zufalls"-Codes.
 */
function bes3IsPaddingPayload(payload) {
  if (!payload || payload.length === 0) return true;
  let nonZero = 0;
  for (let i = 0; i < payload.length; i++) {
    if (payload[i] !== 0) {
      nonZero++;
      if (nonZero > 1) return false;
    }
  }
  return true; // 0 oder 1 Nicht-Null-Byte → Padding/leerer Slot
}

/**
 * 8-Byte-Issue-Code-Blob dekodieren
 * (z. B. `50 00 00 00 53 00 07 00` → Komponenten-ID 0x50 = 80 (LED Remote),
 *  Code-Bytes `53 00 07` → Bosch-Code "530007").
 * Layout: [compId:1B][pad:2B][code:3B Hex-Ziffernpaare][flags:1B];
 * Null-Slots (alle Bytes 0) werden verworfen. Rückgabe: { componentId, code }.
 */
function bes3ParseIssueCodeBytes(bytes) {
  if (!bytes || bytes.length < 8) return null;
  let nonZero = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] !== 0) nonZero++;
  }
  if (nonZero === 0) return null; // leerer/genullter Slot
  // Code-Ziffern: Bytes 4–6 als Hex-Ziffernpaare (High-/Low-Nibble ≤ 9),
  // Byte 7 = Flags/Padding. Plausibilität: Nibbles ≤ 9 (BCD-Ziffern).
  for (let i = 4; i <= 6; i++) {
    if ((bytes[i] & 0x0f) > 9 || (bytes[i] >> 4) > 9) return null;
  }
  const code = bytes.slice(4, 7).map((b) => b.toString(16).padStart(2, "0")).join("").replace(/0+$/, "") || "0";
  const componentId = bytes[0];
  return { componentId, code };
}

/**
 * Issue-Code-Blob im Roh-Payload suchen (Scan über 8-Byte-Fenster).
 * Rückgabe: { componentId, code, offset } oder null.
 */
function bes3FindIssueCodeBlob(payload) {
  if (!payload || payload.length < 8) return null;
  for (let i = 0; i + 8 <= payload.length; i++) {
    const windowBytes = payload.slice(i, i + 8);
    const parsed = bes3ParseIssueCodeBytes(windowBytes);
    if (parsed) return { ...parsed, offset: i };
  }
  return null;
}

/**
 * Kleiner Bosch-Code-Katalog (Auszug, zusammengefasst aus dem Bosch eBike
 * Help Center – Quelle: bes3-workshop/issues.js, MIT). Nicht gelistete
 * Codes werden nach meldender Komponente klassifiziert.
 */
const BES3_ISSUE_CATALOG = {
  "112000": { severity: "ERROR", text: "Bedieneinheit: Smartphone-Verbindung fehlgeschlagen" },
  "112001": { severity: "ERROR", text: "Bedieneinheit: ungültige eBike-Konfiguration" },
  "112002": { severity: "ERROR", text: "Bedieneinheit: Konfigurations-/System-ID-Fehler" },
  "113100": { severity: "WARNING", text: "Mini Remote: Knopfzellenbatterie schwach" },
  "113112": { severity: "CRITICAL_ERROR", text: "Bedieneinheit: Speicherfehler" },
  "213100": { severity: "WARNING", text: "Display: interne Batteriespannung niedrig" },
  "312001": { severity: "WARNING", text: "Akku: Temperatur außerhalb des Ladebereichs" },
  "504000": { severity: "WARNING", text: "Antrieb: Manipulation / Speed-Sensor-Plausibilität" },
  "523001": { severity: "WARNING", text: "Speedsensor: kein Signal" },
  "523005": { severity: "WARNING", text: "Antrieb: Sensorwarnung" },
  "546001": { severity: "WARNING", text: "Licht: elektrischer Fehler am Lichtausgang" },
  "530007": { severity: "INFO", text: "Bedieneinheit: Hinweis-/Statusmeldung (kein Eingriff erforderlich)" }
};

/**
 * Issue klassifizieren: bekannte Codes aus dem Katalog, unbekannte Codes
 * nach meldender Komponente (Bedieneinheiten = Hinweis/Info, Antrieb/Akku
 * = Fehler). Rückgabe: { severity: "ERROR"|"WARNING"|"INFO", text }.
 */
function bes3ClassifyIssue(code, component) {
  const cat = BES3_ISSUE_CATALOG[code];
  if (cat) return { severity: cat.severity, text: cat.text };
  const uiComponent = component === "RemoteControl" || component === "HeadUnit" || component === "Display";
  return {
    severity: uiComponent ? "INFO" : "ERROR",
    text: "Code " + code + " – Bedeutung siehe Bosch-Helpcenter (help.bosch-ebike.com)"
  };
}

/** Nennkapazität/Produktname → Design-Kapazität in Wh. */
function bes3DeriveDesignWh(product, capacityAh) {
  const s = String(product || "");
  let m = s.match(/(\d{3,4})\s*(?:Wh|wh)/);
  if (m) return parseInt(m[1], 10);
  // Bosch-Modellnamen enden oft direkt auf der Wh-Zahl ("PowerTube 750" → 750 Wh)
  m = s.match(/(\d{3,4})\s*$/);
  if (m) return parseInt(m[1], 10);
  if (capacityAh != null && capacityAh > 0) return Math.round(capacityAh * 36.28);
  return null;
}

/** Getesteten Datenpunkt dekodieren. */
function bes3DecodePoint(def, payload) {
  if (payload == null || payload.length === 0) {
    return { ok: true, value: null, display: "(leer)", hex: "" };
  }
  const hex = bes3ToHex(payload);
  switch (def.kind) {
    case "string": {
      const s = bes3DecodeField1String(payload);
      return { ok: s != null, value: s, display: s == null ? "(Format)" : s, hex };
    }
    case "uint": {
      const v = bes3DecodeField1Varint(payload);
      return { ok: v != null, value: v, display: v == null ? "(Format)" : String(v), hex };
    }
    case "norm": {
      const raw = bes3DecodeField1Varint(payload);
      if (raw == null) return { ok: false, value: null, display: "(Format)", hex };
      const real = (def.signed ? bes3ZigzagDecode(raw) : raw) / (def.factor || 1);
      return { ok: true, value: real, display: String(real), hex };
    }
    case "stringList": {
      const list = bes3DecodeStringList(payload);
      return { ok: true, value: list, display: list.filter(Boolean).join(", "), hex };
    }
    case "configIdList": {
      const list = bes3DecodeConfigIdList(payload);
      return { ok: true, value: list, display: list.join(", "), hex };
    }
    case "serviceDue": {
      const v = bes3DecodeServiceDue(payload);
      return { ok: true, value: v, display: v.timestamp || v.odometerM ? "gesetzt" : "nicht gesetzt", hex };
    }
    case "speedConfig": {
      const v = bes3DecodeField1Varint(payload);
      return { ok: v != null, value: v, display: bes3SpeedConfigLabel(v), hex };
    }
    default:
      return { ok: false, value: null, display: hex, hex };
  }
}

const BES3_SPEED_CONFIGS = {
  0: { name: "UNSPECIFIED", kmh: null },
  1: { name: "EUROPE_AUSTRALIA_25KMH", kmh: 25 },
  2: { name: "USA_CANADA_NEW_ZEALAND_20MPH", kmh: 32 },
  3: { name: "JAPAN_24KMH", kmh: 24 },
  4: { name: "SOUTH_KOREA_25KMH", kmh: 25 },
  5: { name: "TAIWAN_25KMH", kmh: 25 },
  6: { name: "EUROPE_45KMH_S_PEDELEC", kmh: 45 },
  7: { name: "USA_28MPH", kmh: 45 },
  8: { name: "EUROPE_ATHLETE_25KMH", kmh: 25 },
  9: { name: "USA_ATHLETE_20MPH", kmh: 32 },
  10: { name: "SOUTH_AFRICA_25KMH", kmh: 25 },
  11: { name: "NEW_ZEALAND_45KMH_S_PEDELEC", kmh: 45 }
};

function bes3SpeedConfigLabel(v) {
  const e = BES3_SPEED_CONFIGS[v];
  return e ? `${e.name}${e.kmh != null ? " (" + e.kmh + " km/h)" : ""}` : `UNBEKANNT(${v})`;
}

/** Regionale Geschwindigkeitskonfiguration → max. km/h (null falls unbekannt). */
function bes3SpeedConfigKmh(v) {
  const e = BES3_SPEED_CONFIGS[v];
  return e ? e.kmh : null;
}

// ==================== 6. SPEZIAL-DEKODIERER/ENKODIERER =====================

/**
 * AssistModeStatisticsNullable: Feld 1 (length-delimited) umhüllt die echte
 * AssistModeStatistics { 1: distance (m, varint), 2: consumedEnergy (Wh, varint) }.
 */
function bes3DecodeAssistModeStatistics(payload) {
  let body = payload;
  if (payload && payload.length >= 1 && (payload[0] >>> 3) === 1 && (payload[0] & 0x7) === 2) {
    const l = bes3ReadVarintAt(payload, 1);
    if (!l) return { distance: null, consumedEnergy: null };
    body = payload.slice(l.next, l.next + l.value);
  }
  let distance = null;
  let consumedEnergy = null;
  let i = 0;
  while (i < body.length) {
    const tag = body[i];
    const fieldNum = tag >>> 3;
    const wireType = tag & 0x7;
    i += 1;
    if (wireType !== 0) break; // beide Felder sind Varints
    const r = bes3ReadVarintAt(body, i);
    if (!r) break;
    i = r.next;
    if (fieldNum === 1) distance = r.value;
    else if (fieldNum === 2) consumedEnergy = r.value;
  }
  return { distance, consumedEnergy };
}

/** AssistModeStatistics-Antwort kodieren (für Mock-Transport/Demo). */
function bes3EncodeAssistModeStatistics(distance, energy) {
  const inner = [];
  if (distance != null) inner.push(0x08, ...bes3EncodeVarint(distance));
  if (energy != null) inner.push(0x10, ...bes3EncodeVarint(energy));
  return [0x0a, ...bes3EncodeVarint(inner.length), ...inner];
}

/** String-Liste (repeated string, Feld 1) – z. B. ASSIST_MODE_SHORT_NAMES. */
function bes3DecodeStringList(payload) {
  const values = [];
  let i = 0;
  while (i < payload.length) {
    const tag = payload[i];
    const fieldNum = tag >>> 3;
    const wireType = tag & 0x7;
    i += 1;
    if (wireType !== 2) break;
    const l = bes3ReadVarintAt(payload, i);
    if (!l) break;
    const content = payload.slice(l.next, l.next + l.value);
    i = l.next + l.value;
    if (fieldNum === 1) values.push(new TextDecoder("utf-8").decode(Uint8Array.from(content)));
  }
  return values;
}

/** String-Liste kodieren (Mock/Demo). */
function bes3EncodeStringList(values) {
  const out = [];
  for (const v of values || []) {
    const b = Array.from(new TextEncoder().encode(String(v || "")));
    out.push(0x0a, ...bes3EncodeVarint(b.length), ...b);
  }
  return out;
}

/** ConfigId-Liste (repeated ConfigId{value: string}, Feld 1) – ACTIVE_ASSIST_MODES. */
function bes3DecodeConfigIdList(payload) {
  const ids = [];
  let i = 0;
  while (i < payload.length) {
    const tag = payload[i];
    const fieldNum = tag >>> 3;
    const wireType = tag & 0x7;
    i += 1;
    if (wireType !== 2) break;
    const l = bes3ReadVarintAt(payload, i);
    if (!l) break;
    const entry = payload.slice(l.next, l.next + l.value);
    i = l.next + l.value;
    if (fieldNum !== 1) continue;
    // Eintrag ist selbst ein ConfigId: Feld 1 (0x0a), Länge, UTF-8.
    if (entry.length >= 2 && entry[0] === 0x0a) {
      const innerLen = entry[1];
      const inner = entry.slice(2, 2 + innerLen);
      if (inner.length === innerLen) {
        ids.push(new TextDecoder("utf-8").decode(Uint8Array.from(inner)));
        continue;
      }
    }
    ids.push(new TextDecoder("utf-8").decode(Uint8Array.from(entry)));
  }
  return ids;
}

/** ConfigId-Liste kodieren (Mock/Demo). */
function bes3EncodeConfigIdList(ids) {
  const out = [];
  for (const id of ids || []) {
    const b = Array.from(new TextEncoder().encode(String(id)));
    const entry = [0x0a, ...bes3EncodeVarint(b.length), ...b];
    out.push(0x0a, ...bes3EncodeVarint(entry.length), ...entry);
  }
  return out;
}

/** ServiceDue { 1: Timestamp{1: sint64 zigzag}, 2: odometer (m) }. */
function bes3DecodeServiceDue(payload) {
  const out = { timestamp: 0, odometerM: 0 };
  let i = 0;
  while (i < payload.length) {
    const tag = payload[i];
    const fieldNum = tag >>> 3;
    const wireType = tag & 0x7;
    i += 1;
    if (wireType === 0) {
      const r = bes3ReadVarintAt(payload, i);
      if (!r) break;
      i = r.next;
      if (fieldNum === 2) out.odometerM = r.value;
    } else if (wireType === 2) {
      const l = bes3ReadVarintAt(payload, i);
      if (!l) break;
      const content = payload.slice(l.next, l.next + l.value);
      i = l.next + l.value;
      if (fieldNum === 1) {
        const inner = bes3ParseFields(content);
        if (inner[1] && inner[1].wireType === 0) out.timestamp = bes3ZigzagDecode(inner[1].value);
      }
    } else break;
  }
  return out;
}

/** ServiceDue kodieren (Mock/Demo). */
function bes3EncodeServiceDue(timestamp, odometerM) {
  const ts = [0x08, ...bes3EncodeVarint(bes3ZigzagEncode(timestamp))];
  const out = [0x0a, ...bes3EncodeVarint(ts.length), ...ts];
  if (odometerM) out.push(0x10, ...bes3EncodeVarint(odometerM));
  return out;
}

/** ConfigId-Argument ({value: string}, Feld 1) für Modus-RPCs. */
function bes3EncodeConfigIdArg(idString) {
  const strBytes = Array.from(new TextEncoder().encode(String(idString)));
  return [0x0a, ...bes3EncodeVarint(strBytes.length), ...strBytes];
}

/** ConfigId-Argument dekodieren (Mock). */
function bes3DecodeConfigIdArg(arg) {
  if (!arg || arg.length < 2 || arg[0] !== 0x0a) return null;
  const l = bes3ReadVarintAt(arg, 1);
  if (!l) return null;
  return new TextDecoder("utf-8").decode(Uint8Array.from(arg.slice(l.next, l.next + l.value)));
}

// DiagnosticCommandEnum (DiagnosticTool-3-Protobuf, bestätigt):
const Bes3DiagnosticCommand = {
  GET_ISSUE_COUNT: 4,
  READ_ISSUE_BY_NUMBER: 5
};

const BES3_DIAGNOSTIC_RETURN_VALUES = {
  0: "SUCCESS",
  1: "DOES_NOT_EXIST",
  2: "UNKNOWN_ISSUE",
  3: "FAILURE",
  4: "INVALID_ISSUE_COUNT",
  5: "NO_ACCESS",
  6: "UNKNOWN_COMMAND"
};

/**
 * ExecuteInformationManagerCommandParameters:
 * Feld 1 = Kommando (Enum), Feld 3 = entryNumber (uint) – Feld 2 (issueId)
 * nur für READ_ISSUE_BY_KEY/DELETE nötig, hier nie gesendet.
 */
function bes3EncodeIssueCommandArg(command, entryNumber) {
  const bytes = [0x08, command];
  if (entryNumber) bytes.push(0x18, ...bes3EncodeVarint(entryNumber));
  return bytes;
}

/**
 * ExecuteInformationManagerCommandReturn dekodieren:
 * Feld 1 = IssueDataFrame{ 2: Timestamp{1: sint64 zigzag}, 3: activationCount },
 * Feld 2 = Echo der Anfrage{ 2: IssueId{ 1: uint } },
 * Feld 3 = returnValue (Enum), Feld 4 = entryCount.
 */
function bes3DecodeIssueReturn(payload) {
  const out = { returnValue: 0, entryCount: 0, issueId: null, timestamp: null, activationCount: null };
  let i = 0;
  while (i < payload.length) {
    const tag = payload[i];
    const fieldNum = tag >>> 3;
    const wireType = tag & 0x7;
    i += 1;
    if (wireType === 0) {
      const r = bes3ReadVarintAt(payload, i);
      if (!r) break;
      i = r.next;
      if (fieldNum === 3) out.returnValue = r.value;
      else if (fieldNum === 4) out.entryCount = r.value;
    } else if (wireType === 2) {
      const l = bes3ReadVarintAt(payload, i);
      if (!l) break;
      const content = payload.slice(l.next, l.next + l.value);
      i = l.next + l.value;
      if (fieldNum === 1) {
        // IssueDataFrame
        let j = 0;
        while (j < content.length) {
          const t2 = content[j];
          const fn2 = t2 >>> 3;
          const wt2 = t2 & 0x7;
          j += 1;
          if (wt2 === 0) {
            const rr = bes3ReadVarintAt(content, j);
            if (!rr) break;
            j = rr.next;
            if (fn2 === 3) out.activationCount = rr.value;
          } else if (wt2 === 2) {
            const ll = bes3ReadVarintAt(content, j);
            if (!ll) break;
            const sub = content.slice(ll.next, ll.next + ll.value);
            j = ll.next + ll.value;
            if (fn2 === 2) {
              const ts = bes3ParseFields(sub);
              if (ts[1] && ts[1].wireType === 0) out.timestamp = bes3ZigzagDecode(ts[1].value);
            }
          } else break;
        }
      } else if (fieldNum === 2) {
        // Echo der Anfrage → IssueId{1: uint}
        let j = 0;
        while (j < content.length) {
          const t2 = content[j];
          const fn2 = t2 >>> 3;
          const wt2 = t2 & 0x7;
          j += 1;
          if (wt2 === 0) {
            const rr = bes3ReadVarintAt(content, j);
            if (!rr) break;
            j = rr.next;
          } else if (wt2 === 2) {
            const ll = bes3ReadVarintAt(content, j);
            if (!ll) break;
            const sub = content.slice(ll.next, ll.next + ll.value);
            j = ll.next + ll.value;
            if (fn2 === 2) {
              const iid = bes3ParseFields(sub);
              if (iid[1] && iid[1].wireType === 0) out.issueId = iid[1].value;
            }
          } else break;
        }
      }
    } else break;
  }
  return out;
}

/** READ_ISSUE_BY_NUMBER-Antwort kodieren (Mock/Demo). */
function bes3EncodeIssueReturn(issueId, timestamp, activationCount) {
  const ts = [0x08, ...bes3EncodeVarint(bes3ZigzagEncode(timestamp))];
  const frame = [
    0x12, ...bes3EncodeVarint(ts.length), ...ts,
    0x18, ...bes3EncodeVarint(activationCount)
  ];
  const iid = [0x08, ...bes3EncodeVarint(issueId)];
  const echo = [0x12, ...bes3EncodeVarint(iid.length), ...iid];
  return [
    0x0a, ...bes3EncodeVarint(frame.length), ...frame,
    0x12, ...bes3EncodeVarint(echo.length), ...echo
  ];
}

/** GET_ISSUE_COUNT-Antwort kodieren (Mock/Demo): nur Feld 4 = entryCount. */
function bes3EncodeIssueCountReturn(count) {
  return [0x20, ...bes3EncodeVarint(count)];
}

/**
 * Modusname → Standardschlüssel des Berichts-Dashboards
 * (OFF / ECO / TOUR+ / eMTB / TURBO / ANDERE).
 */
function bes3ModeKey(name) {
  const n = String(name || "").toUpperCase().replace(/\+/g, "").trim();
  if (n === "OFF" || n === "AUS") return "OFF";
  if (n === "ECO") return "ECO";
  if (n.startsWith("TOUR")) return "TOUR+";
  if (n.startsWith("EMTB") || n === "MTB") return "eMTB";
  if (n.startsWith("TURBO") || n.startsWith("BOOST") || n.startsWith("SPORT")) return "TURBO";
  return "ANDERE";
}

// ==================== 7. WEBUSB-TRANSPORT (echte Hardware) ==================
// Portiert aus bes3-workshop/web/transport-webusb.js (MIT). Die USB↔MCSP-
// Bridge MUSS vor dem ersten Frame initialisiert werden – sonst quittiert
// die USB-Schicht zwar die Schreibvorgänge, die BES3-Bus-Seite bleibt aber
// stumm (jeder Lesevorgang läuft in einen Timeout).
class Bes3WebUsbTransport {
  constructor(device, log) {
    this.device = device;
    this.log = log || (() => {});
  }

  async open() {
    await this.device.open();
    await this.device.claimInterface(0);
    await this.init();
  }

  // Bridge-Initialisierung (aus der Capture-Sequenz des Referenzprojekts):
  //  1) Vendor-IN 0x01 (1 Byte Bridge-Status)
  //  2) fünf Vendor-OUT-Transfers (0x00, 0x43, 0x23, 0x41, 0x21); 0x43/0x23
  //     mit fester 9-Byte-Konfiguration
  //  3) MCSP-Sitzungshandshake: 0x10-Opcode-Frames, deren Antworten
  //     verworfen werden, damit sie spätere Lesevorgänge nicht stören.
  async init() {
    const cfg = Uint8Array.from([0x00, 0x80, 0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x00]);
    const vout = (request, data) =>
      this.device.controlTransferOut(
        { requestType: "vendor", recipient: "interface", request, value: 0, index: 0 },
        data || new Uint8Array(0)
      );

    this.log("SYS", "USB-MCSP-Bridge wird initialisiert …");
    await this.device.controlTransferIn(
      { requestType: "vendor", recipient: "interface", request: 0x01, value: 0, index: 0 },
      1
    );
    await vout(0x00);
    await vout(0x43, cfg);
    await vout(0x23, cfg);
    await vout(0x41);
    await vout(0x21);

    const handshake = [
      [0x10, 0x02, 0x01, 0x03],
      [0x10, 0x03, 0x04, 0x04, 0x00],
      [0x10, 0x06, 0x02, 0x01, 0x00, 0x10, 0x00, 0x00],
      [0x10, 0x06, 0x02, 0x02, 0x00, 0x10, 0x00, 0x00],
      [0x10, 0x06, 0x02, 0x03, 0x00, 0x10, 0x00, 0x00],
      [0x10, 0x06, 0x02, 0x04, 0x00, 0x00, 0x00, 0x00],
      [0x10, 0x06, 0x02, 0x05, 0x00, 0x00, 0x00, 0x00],
      [0x10, 0x06, 0x02, 0x06, 0x00, 0x00, 0x00, 0x00],
      [0x10, 0x06, 0x02, 0x07, 0x00, 0x00, 0x00, 0x00]
    ];
    for (const frame of handshake) {
      this.log("TX", "MCSP-Handshake", Uint8Array.from(frame));
      await this.doMcspWrite(Uint8Array.from(frame));
      for (let i = 0; i < 4; i++) {
        if (!(await this.readNextFrame(2, 3))) break;
      }
    }
    this.log("SYS", "USB-MCSP-Bridge initialisiert und Handshake abgeschlossen.");
  }

  async close() {
    try {
      if (this.device && typeof this.device.releaseInterface === "function") {
        await this.device.releaseInterface(0);
      }
    } catch (_) {}
    try {
      await this.device.close();
    } catch (_) {}
    this.log("SYS", "USB-Verbindung geschlossen.");
  }

  /**
   * Frame senden: erst die Frame-Länge (uint32 LE) per Vendor-Request 0x48
   * ankündigen, dann den Frame auf 64-Byte-Blöcke aufpolstert an EP 4
   * schreiben und die ACK-Antwort (3 Bytes) abwarten.
   */
  async doMcspWrite(payload) {
    const lengthBuf = new Uint8Array(4);
    new DataView(lengthBuf.buffer).setUint32(0, payload.length, true);
    await this.device.controlTransferOut(
      { requestType: "vendor", recipient: "interface", request: 0x48, value: 0, index: 0 },
      lengthBuf
    );

    const padded = bes3PadPayload(payload);
    const outResult = await this.device.transferOut(BES3_EP_OUT, padded);
    if (outResult.status !== "ok") {
      throw new Error(`USB bulk OUT fehlgeschlagen: status = ${outResult.status}`);
    }
    if (typeof outResult.bytesWritten === "number" && outResult.bytesWritten < padded.byteLength) {
      throw new Error(`USB bulk OUT unvollständig: ${outResult.bytesWritten} von ${padded.byteLength} Bytes`);
    }

    for (let tries = 0; tries < 10; tries++) {
      const res = await this.device.controlTransferIn(
        { requestType: "vendor", recipient: "interface", request: 0x47, value: 0, index: 0 },
        3
      );
      if (res.status !== "ok" || !res.data || res.data.byteLength < 3) {
        await bes3Sleep(20);
        continue;
      }
      const ack = new Uint8Array(res.data.buffer, res.data.byteOffset, res.data.byteLength);
      const state = bes3AckState(ack);
      if (state.state === "busy" || state.state === "short") {
        await bes3Sleep(20);
        continue;
      }
      if (state.state === "error") {
        throw new Error(`Schreibfehler der Bridge, Statusbyte = ${state.status}`);
      }
      return;
    }
    throw new Error("Schreibvorgang nicht bestätigt (ACK-Timeout)");
  }

  /**
   * Nächsten Frame von EP 3 lesen: Vendor-Request 0x44 meldet die anstehende
   * Länge, der Bulk-IN-Transfer holt sie ab und 0x45 quittiert den Empfang.
   */
  async readNextFrame(maxPolls = 50, pollDelayMs = 5) {
    for (let i = 0; i < maxPolls; i++) {
      const res = await this.device.controlTransferIn(
        { requestType: "vendor", recipient: "interface", request: 0x44, value: 0, index: 0 },
        7
      );
      if (res.status !== "ok" || !res.data || res.data.byteLength < 4) {
        await bes3Sleep(pollDelayMs);
        continue;
      }
      const length = res.data.getUint32(0, true);
      if (length === 0 || bes3ExceedsMaxFrame(length)) {
        await bes3Sleep(pollDelayMs);
        continue;
      }
      const inRes = await this.device.transferIn(BES3_EP_IN, length);
      if (inRes.status !== "ok") {
        if (inRes.status === "stall" && typeof this.device.clearHalt === "function") {
          try { await this.device.clearHalt("in", BES3_EP_IN); } catch (_) {}
        }
        await bes3Sleep(pollDelayMs);
        continue;
      }
      await this.device.controlTransferOut(
        { requestType: "vendor", recipient: "interface", request: 0x45, value: 0, index: 0 },
        new Uint8Array(0)
      );
      if (!inRes.data || inRes.data.byteLength < length) {
        await bes3Sleep(pollDelayMs);
        continue;
      }
      return new Uint8Array(inRes.data.buffer, inRes.data.byteOffset, inRes.data.byteLength);
    }
    return null;
  }
}

// ---- USB-ACK-Hilfsfunktionen (aus bes3-workshop/web/workshop/usb-ack.js) ----
function bes3AckState(bytes) {
  if (!bytes || bytes.length < 3) return { state: "short", status: null };
  if (bytes[0] === 3 || bytes[1] === 3) return { state: "busy", status: null };
  if (bytes[2] !== 0) return { state: "error", status: bytes[2] };
  return { state: "ok", status: 0 };
}

/** Auf 64-Byte-Blöcke des Endpoints aufrunden. */
function bes3PadPayload(payload) {
  const bytes = payload instanceof Uint8Array ? payload : Uint8Array.from(payload || []);
  const padding = bytes.length % 64;
  const out = new Uint8Array(padding > 0 ? bytes.length + (64 - padding) : bytes.length);
  out.set(bytes);
  return out;
}

function bes3ExceedsMaxFrame(length) {
  return Number(length) > 65536;
}

// ==================== 8. MOCK-TRANSPORT & DEMO-DATEN =======================
/**
 * Simuliertes BES3-E-Bike: beantwortet echte MCSP-Frame-Anfragen mit
 * generischen Testdaten. Damit durchläuft „Demo-Daten simulieren“ die
 * KOMPLETTE echte Pipeline (Frame-Bau → Protobuf-Decoder → Dashboard)
 * ohne Hardware. Deterministisch für Tests, randomize=true für Zufall.
 */
function bes3CreateDemoData(randomize = false) {
  const rnd = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;
  const num = (v) => [0x08, ...bes3EncodeVarint(v)];
  const str = (s) => {
    const b = Array.from(new TextEncoder().encode(String(s || "")));
    return [0x0a, ...bes3EncodeVarint(b.length), ...b];
  };

  // ---- Werte (deterministisch: Referenz-Demobike / randomize: Zufall) ----
  const soh = randomize ? rnd(80, 100) : 95;
  const soc = randomize ? rnd(20, 95) : 78;
  const capacityAh = randomize ? [17, 20, 21, 25][rnd(0, 3)] : 20;
  const cycles = randomize ? rnd(3, 400) * 10 : 135;
  const voltageMv = randomize ? rnd(34500, 42000) : 39080;
  const tempX10 = randomize ? rnd(50, 350) : 215; // Rohwert ÷10 → 21,5 °C
  const remainWh = randomize
    ? Math.round(fullChargeWh * (soc / 100) * 10)
    : 4981; // Rohwert ÷10 → 498,1 Wh
  const fullChargeWh = randomize ? Math.round(capacityAh * 36.28) : 726;
  const deliveredWh = randomize ? rnd(500, 30000) : 7308;
  const odometerM = randomize ? rnd(100, 15000) * 1000 : 1022389; // → 1022,4 km
  const powerOnH = randomize ? rnd(50, 800) : 143;
  const supportH = randomize ? Math.max(5, Math.round(powerOnH * 0.3)) : 34;
  const wheelMm = randomize ? [2200, 2250, 2300, 2350][rnd(0, 3)] : 2340;
  const serviceOdoM = odometerM + (randomize ? rnd(200, 2500) * 1000 : 277611);
  const serviceTs = randomize
    ? Math.floor(Date.now() / 1000) + rnd(30, 400) * 86400
    : Math.floor(new Date(Date.UTC(2026, 8, 1)).getTime() / 1000);

  const modeConfigIds = ["A100M00040", "A100MAAAA0", "A100MSPIC7"];
  const modeNames = ["OFF", "ECO", "TOUR+", "eMTB+", ""];
  let modeStats;
  if (randomize) {
    const weights = [rnd(1, 20), rnd(5, 60), rnd(20, 90), rnd(10, 70)];
    const wSum = weights.reduce((a, x) => a + x, 0);
    modeStats = {
      "0": { distance: Math.floor(odometerM * 0.02), energy: 0 },
      A100M00040: { distance: Math.floor((odometerM * weights[0]) / wSum), energy: rnd(20, 500) },
      A100MAAAA0: { distance: Math.floor((odometerM * weights[1]) / wSum), energy: rnd(500, 4000) },
      A100MSPIC7: { distance: Math.floor((odometerM * weights[2]) / wSum), energy: rnd(500, 4000) }
    };
  } else {
    modeStats = {
      "0": { distance: 11773, energy: 0 },
      A100M00040: { distance: 101538, energy: 360 },
      A100MAAAA0: { distance: 455190, energy: 2802 },
      A100MSPIC7: { distance: 143593, energy: 1859 }
    };
  }

  const driveSerial = randomize ? `DEMO-DU-${rnd(100000, 999999)}` : "DEMO-SERIAL-DU-0001";
  const battSerial = randomize ? `DEMO-BAT-${rnd(100000, 999999)}` : "DEMO-SERIAL-BAT-0002";
  const issuePool = [0x112000, 0x504000, 0x523001, 0x546001]; // echte BES3-Codes (hex)
  const issues = {
    DriveUnit: randomize
      ? [{ id: issuePool[rnd(0, issuePool.length - 1)], ts: Math.floor(Date.now() / 1000) - rnd(1, 300) * 86400, count: rnd(1, 9) }]
      : [{ id: 0x504000, ts: Math.floor(new Date(Date.UTC(2025, 10, 15, 10, 30)).getTime() / 1000), count: 2 }],
    Battery: [],
    RemoteControl: []
  };

  const points = {
    // DriveUnit
    6183: str("Performance Line CX"),
    6190: str("Drive Unit Performance Line CX"),
    6145: str(driveSerial),
    6146: str("EB111000001"),
    6147: str("BDU3741"),
    6148: str("1.0.0"),
    6150: str("19.54.0"),
    6168: num(odometerM),
    6169: num(powerOnH),
    6253: num(supportH),
    6185: num(wheelMm * 10),
    6184: num(22100),
    6195: str("M000002"),
    6252: str("Demo Bikes"),
    6238: str("DEMO-BIKE-0001"),
    6261: str("Demo Modell"),
    6269: num(1),
    6167: num(2500),
    6163: num(2500),
    6156: bes3EncodeStringList(modeNames),
    6222: bes3EncodeConfigIdList(modeConfigIds),
    // Battery (Slot 1)
    155: str("PowerTube 750"),
    129: str(battSerial),
    130: str("EB1210003A"),
    132: str("1.2"),
    134: str("19.17.1"),
    136: num(soc),
    139: num(cycles),            // 0x008B (Rohwert ÷10 = Zyklen)
    140: num(voltageMv),
    146: num(remainWh),
    150: num(tempX10),           // 0x0096 (Rohwert ÷10 = °C)
    156: num(deliveredWh),
    180: num(fullChargeWh * 10), // 0x00B4 (Rohwert ÷10 = Wh)
    216: num(soh),
    226: num(capacityAh * 100),  // 0x00E2 (Rohwert ÷100 = Ah)
    // RemoteControl
    8303: str("System Controller"),
    8581: bes3EncodeServiceDue(serviceTs, serviceOdoM)
  };

  const componentByIssueAddr = (addr) =>
    addr === 4229 ? "DriveUnit"
    : addr === 172 ? "Battery"
    : addr === 684 ? "Battery2"
    : addr === 2583 ? "ConnectModule"
    : addr === 3095 ? "HeadUnit"
    : addr === 8488 ? "RemoteControl"
    : addr === 2340 ? "AntiLockBrakeSystem"
    : null;

  const api = { points, handleRpc: null, issues };

  api.handleRpc = (addr, arg) => {
    if (addr === 4236) {
      // GET_ASSIST_MODE_STATISTICS(ConfigId)
      const id = bes3DecodeConfigIdArg(arg);
      const s = modeStats[id];
      if (!s) return null; // Bus schweigt
      return bes3EncodeAssistModeStatistics(s.distance, s.energy);
    }
    const component = componentByIssueAddr(addr);
    if (component) {
      // EXECUTE_INFORMATION_MANAGER_COMMAND_BOSCH
      const cmd = arg.length >= 2 && arg[0] === 0x08 ? arg[1] : null;
      const list = api.issues[component] || [];
      if (cmd === Bes3DiagnosticCommand.GET_ISSUE_COUNT) {
        return bes3EncodeIssueCountReturn(list.length);
      }
      if (cmd === Bes3DiagnosticCommand.READ_ISSUE_BY_NUMBER) {
        const entry = arg.length > 2 && arg[2] === 0x18 ? bes3ReadVarintAt(arg, 3) : null;
        const k = entry ? entry.value : 0;
        if (k >= list.length) return [0x18, 0x01]; // DOES_NOT_EXIST
        const it = list[k];
        return bes3EncodeIssueReturn(it.id, it.ts, it.count);
      }
      return null;
    }
    return null;
  };

  return api;
}

/**
 * Mock-Transport: implementiert dieselbe Schnittstelle wie
 * Bes3WebUsbTransport (open / close / doMcspWrite / readNextFrame) und
 * beantwortet MCSP-Frames mit den Demo-Daten. Unbekannte Adressen bleiben
 * unbeantwortet – wie eine nicht vorhandene Komponente am echten Bus.
 */
class Bes3MockTransport {
  constructor(data, log) {
    this.data = data;
    this.log = log || (() => {});
    this.queue = [];
    this.pollDelayMs = 4;
    this.dropNextResponse = 0; // für Tests: erste Antwort verlieren (Retry-Pfad)
  }

  async open() {
    this.log("SYS", "Demo-Modus: simuliertes BES3-E-Bike aktiv (echte Protokoll-Pipeline).");
  }

  async close() {
    this.queue = [];
  }

  async doMcspWrite(payload) {
    const bytes = Array.from(payload);
    if (bytes[0] !== BES3_BLOCK_OP) return; // 0x10-Handshake: akzeptieren, nichts antworten
    const len = bytes[1];
    const body = bytes.slice(2, 2 + len);
    if (body.length < 5) return;
    const addr = ((body[2] & 0x7f) << 8) | body[3];
    const type = (body[4] >> 4) & 0x0f;
    const seq = body[4] & 0x0f;
    const arg = body.slice(5);

    let response = null;
    if (type === Bes3MessageType.READ) {
      const key = String(addr);
      if (Object.prototype.hasOwnProperty.call(this.data.points, key)) {
        response = this.data.points[key];
      } else {
        return; // Adresse existiert am simulierten Bus nicht → Timeout oben
      }
    } else if (type === Bes3MessageType.RPC) {
      response = this.data.handleRpc(addr, arg);
      if (response == null) return;
    } else {
      return;
    }

    // Antwort: src = Zieladresse (MSB klar), dst = 0x8E10 (implizit SUCCESS)
    const respType = type + 1; // READ→READ_RESPONSE, RPC→RPC_RESPONSE
    const bodyOut = [
      (addr >> 8) & 0x7f,
      addr & 0xff,
      0x8e,
      0x10,
      ((respType & 0x0f) << 4) | (seq & 0x0f),
      ...(Array.isArray(response) ? response : Array.from(response))
    ];
    this.queue.push(Uint8Array.from([BES3_BLOCK_OP, bodyOut.length, ...bodyOut]));
  }

  async readNextFrame() {
    await bes3Sleep(this.pollDelayMs);
    return this.queue.shift() || null;
  }
}

// ==================== 9. ENGINE (Sitzung & Auslese-Orchestrierung) =========
/**
 * Steuert die BES3-Kommunikation: Sequenzzähler, serialisierte Operationen,
 * Wiederholungslogik (3 Versuche, 450/700 ms), Antwort-Matching auf
 * Adresse+Typ+Sequenz, Keepalive und den kompletten Auslese-Orchestrierer.
 */
class Bes3Engine {
  constructor(transport, log) {
    this.transport = transport;
    this.log = log || (() => {});
    this.seq = 0;
    this.busyCount = 0;
    this._busy = Promise.resolve();
    this._aborted = false;
  }

  abort() {
    this._aborted = true;
  }

  nextSeq() {
    const s = this.seq;
    this.seq = (this.seq + 1) & 0x0f;
    return s;
  }

  /** Alle Transportoperationen serialisieren (niemals parallel). */
  exclusive(fn) {
    const run = this._busy.then(async () => {
      this.busyCount++;
      try {
        return await fn();
      } finally {
        this.busyCount--;
      }
    });
    this._busy = run.catch(() => {});
    return run;
  }

  /** Wartende Antworten verwerfen (drain), damit keine Alt-Frames matchen. */
  async drain(ms) {
    const until = Date.now() + ms;
    for (let i = 0; i < 6 && Date.now() < until; i++) {
      if (!this.transport) return;
      let f;
      try {
        f = await this.transport.readNextFrame(1, 2);
      } catch (_) {
        return;
      }
      if (!f) return;
    }
  }

  async send(frame) {
    if (!this.transport) return false;
    try {
      await this.transport.doMcspWrite(frame);
      return true;
    } catch (err) {
      this.log("ERR", `Sendefehler: ${err && err.message ? err.message : err}`);
      return false;
    }
  }

  /** Wartet auf eine Antwort, die Adresse + Typ + Sequenz exakt matcht. */
  async awaitResponse(addr, type, seq, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && !this._aborted) {
      let frame = null;
      try {
        frame = await this.transport.readNextFrame(4, 4);
      } catch (_) {
        return null;
      }
      if (!frame) continue;
      this.log("RX", "MCSP-Frame empfangen", frame);
      const parsed = bes3ParseReadResponseFrame(frame);
      if (!parsed) {
        const notify = bes3ParseNotifyMessage(frame);
        if (notify) this.log("SYS", `Notify/Push von 0x${notify.addr.toString(16).toUpperCase()} verworfen (keine Diagnoseantwort)`, frame);
        continue;
      }
      const gotAddr = (parsed.addrHigh << 8) | parsed.addrLow;
      if (gotAddr === (addr & 0x7fff) && parsed.type === type && parsed.seq === seq) {
        return parsed;
      }
      // Antwort eines anderen Requests: verwerfen (wurde evtl. schon drain't)
    }
    return null;
  }

  /**
   * Datenpunkt lesen: 3 Versuche (450 ms erster, danach 700 ms), matching nur
   * auf exakte Antwort. status: ok | declined | timeout | interrupted.
   */
  readPoint(addr, opts) {
    const options = opts || {};
    const attempts = options.attempts || 3;
    const timeoutFirst = options.timeoutFirst || 450;
    const timeoutRetry = options.timeoutRetry || 700;
    return this.exclusive(async () => {
      for (let attempt = 0; attempt < attempts; attempt++) {
        if (this._aborted) return { status: "interrupted", payload: null };
        const s = this.nextSeq();
        await this.drain(10);
        if (this._aborted) return { status: "interrupted", payload: null };
        const frame = bes3BuildReadRequestFrame(addr, s);
        if (!(await this.send(frame))) continue;
        const r = await this.awaitResponse(addr, Bes3MessageType.READ_RESPONSE, s, attempt === 0 ? timeoutFirst : timeoutRetry);
        if (this._aborted) return { status: "interrupted", payload: null };
        if (r) {
          if (!r.ok) return { status: "declined", statusName: r.statusName, payload: null };
          return { status: "ok", payload: Array.from(r.payload) };
        }
        await this.drain(60);
      }
      return { status: "timeout", payload: null };
    });
  }

  /** Lese-RPC mit Wiederholungen (Fehlerspeicher/Modus-Statistik). */
  rpc(addr, argPayload, opts) {
    const options = opts || {};
    const attempts = options.attempts || 3;
    return this.exclusive(async () => {
      for (let attempt = 0; attempt < attempts; attempt++) {
        if (this._aborted) return { status: "interrupted", payload: null };
        const s = this.nextSeq();
        const frame = bes3BuildRpcCallFrameWithArg(addr, s, argPayload);
        await this.drain(10);
        if (this._aborted) return { status: "interrupted", payload: null };
        if (!(await this.send(frame))) {
          await this.drain(60);
          continue;
        }
        const r = await this.awaitResponse(addr, Bes3MessageType.RPC_RESPONSE, s, attempt === 0 ? 600 : 900);
        if (this._aborted) return { status: "interrupted", payload: null };
        if (r) {
          if (!r.ok) return { status: "declined", statusName: r.statusName, payload: null };
          return { status: "ok", payload: Array.from(r.payload) };
        }
        await this.drain(60);
      }
      return { status: "timeout", payload: null };
    });
  }

  /** Verbindung halten: Timeout des Bikes zurücksetzen (ein Versuch). */
  async keepalive() {
    if (!this.transport || this.busyCount > 0) return true;
    return this.exclusive(async () => {
      const s = this.nextSeq();
      const sent = await this.send(bes3BuildFrame(BES3_KEEPALIVE_ADDR, Bes3MessageType.RPC, s));
      if (!sent) return false;
      const r = await this.awaitResponse(BES3_KEEPALIVE_ADDR, Bes3MessageType.RPC_RESPONSE, s, 350);
      return !!r;
    });
  }

  /**
   * Modus-Statistiken: ACTIVE_ASSIST_MODES + Kurznamen wurden bereits gelesen;
   * je ConfigId wird GET_ASSIST_MODE_STATISTICS aufgerufen. Ein Slot ohne
   * ConfigId ist deaktiviert (z. B. leerer TURBO-Slot) und bleibt ohne Werte.
   */
  async readModeStatistics(activeIds, modeNames) {
    const ids = ["0"];
    (activeIds || []).forEach((id) => {
      if (id && !ids.includes(id)) ids.push(id);
    });
    const aligned = !modeNames || modeNames.length === ids.length || modeNames.length === ids.length + 1;
    const modes = ids.map((configId, i) => ({
      configId,
      name: (aligned ? modeNames[i] : modeNames[i - 1]) || (i === 0 ? "OFF" : `Modus ${i}`),
      active: true,
      distanceM: null,
      energyWh: null
    }));
    if (aligned && modeNames && modeNames.length > ids.length) {
      for (let i = ids.length; i < modeNames.length; i++) {
        if (!modeNames[i]) continue;
        modes.push({ configId: null, name: modeNames[i], active: false, distanceM: null, energyWh: null });
      }
    }
    for (const m of modes) {
      if (this._aborted) return modes;
      if (!m.configId) continue; // deaktivierter Slot: keine Statistik möglich
      const r = await this.rpc(4236, bes3EncodeConfigIdArg(m.configId), { attempts: 2 });
      if (this._aborted) return modes;
      if (r.status === "ok") {
        const s = bes3DecodeAssistModeStatistics(r.payload);
        m.distanceM = s.distance;
        m.energyWh = s.consumedEnergy;
      }
    }
    return modes;
  }

  /**
   * Fehlerspeicher aller vorhandenen Komponenten scannen:
   * GET_ISSUE_COUNT, dann READ_ISSUE_BY_NUMBER(0..n) bis DOES_NOT_EXIST.
   * Leere/genullte Slots werden gefiltert; die Code-Anzeige erfolgt als
   * 6-stelliger Hex-Code (z. B. "530007") inkl. Schweregrad/Klartext.
   */
  async scanIssues(components) {
    const issues = [];
    for (const component of components) {
      if (this._aborted) return issues;
      const addr = BES3_ISSUE_SCAN[component];
      if (addr == null) continue;
      const countRes = await this.rpc(addr, bes3EncodeIssueCommandArg(Bes3DiagnosticCommand.GET_ISSUE_COUNT, 0), { attempts: 2 });
      if (this._aborted) return issues;
      if (countRes.status !== "ok") continue;
      const c = bes3DecodeIssueReturn(countRes.payload);
      const total = c.entryCount || 0;
      const n = Math.min(total, 40);
      for (let k = 0; k < n; k++) {
        if (this._aborted) return issues;
        const r = await this.rpc(addr, bes3EncodeIssueCommandArg(Bes3DiagnosticCommand.READ_ISSUE_BY_NUMBER, k), { attempts: 2 });
        if (this._aborted) return issues;
        if (r.status !== "ok") break;
        const payload = Uint8Array.from(r.payload);
        // Leere/genullte Slots konsequent herausfiltern (keine „Zufalls"-Codes)
        if (bes3IsPaddingPayload(payload)) continue;
        const d = bes3DecodeIssueReturn(payload);
        if (d.returnValue === 1) break; // DOES_NOT_EXIST = echtes Listenende
        if (d.returnValue !== 0 || d.issueId == null) {
          // Fallback: 8-Byte-Code-Blob direkt im Payload suchen
          const blob = bes3FindIssueCodeBlob(payload);
          if (!blob) continue;
          const cls = bes3ClassifyIssue(blob.code, component);
          issues.push({
            component,
            issueId: parseInt(blob.code, 16),
            code: blob.code,
            severity: cls.severity,
            text: cls.text,
            timestamp: null,
            activationCount: null
          });
          continue;
        }
        if (d.issueId === 0) continue;
        const code = bes3FormatIssueId(d.issueId);
        const cls = bes3ClassifyIssue(code, component);
        issues.push({
          component,
          issueId: d.issueId,
          code,
          severity: cls.severity,
          text: cls.text,
          timestamp: d.timestamp,
          activationCount: d.activationCount
        });
      }
    }
    return issues;
  }

  /**
   * Komplette Diagnose-Auslesung (Orchestrierung):
   *  1) Komponenten über PRODUCT_NAME erkennen
   *  2) Datenpunkte je vorhandener Komponente lesen und dekodieren
   *  3) Unterstützungsmodi + je-Modus-Statistiken (RPC)
   *  4) Fehlerspeicher je Komponente (RPC)
   *  5) Service-Termin (RemoteControl.SERVICE_DUE)
   * Ergebnis: strukturiertes Objekt passend zum Berichts-Datenmodell.
   */
  async readDashboard(onProgress) {
    const progress = onProgress || (() => {});
    this._aborted = false;
    const out = {
      components: [],
      battery: null,
      battery2: null,
      drive: {},
      remote: {},
      modes: [],
      issues: [],
      serviceDue: null,
      raw: {}
    };

    // ---- 1) Komponenten erkennen ----
    const present = [];
    for (const component of Object.keys(BES3_READ_PLAN)) {
      if (this._aborted) return out;
      const probe = BES3_READ_PLAN[component].probe;
      const res = await this.readPoint(probe, { attempts: 1, timeoutFirst: 400 });
      if (res.status === "ok") {
        present.push(component);
        out.components.push(component);
        this.log("SYS", `${component} erkannt.`);
      } else if (BES3_ISSUE_SCAN[component] != null && BES3_PROBE_ONLY[component] != null) {
        const res2 = await this.readPoint(BES3_PROBE_ONLY[component], { attempts: 1, timeoutFirst: 400 });
        if (res2.status === "ok") {
          present.push(component);
          out.components.push(component);
          this.log("SYS", `${component} erkannt (ohne Datenpunkte, nur Fehlerspeicher).`);
        }
      }
    }

    // ---- 2) Datenpunkte lesen ----
    const readComponent = async (component, target) => {
      const plan = BES3_READ_PLAN[component];
      if (!plan || !present.includes(component)) return;
      this.log("SYS", `Lese ${component} (${Object.keys(plan.points).length} Datenpunkte) …`);
      progress(component);
      const values = {};
      for (const [key, def] of Object.entries(plan.points)) {
        if (this._aborted) return;
        const res = await this.readPoint(def.addr);
        if (res.status === "ok") {
          const decoded = bes3DecodePoint(def, res.payload);
          values[key] = decoded.value;
          out.raw[def.addr] = { component, key, label: def.label, ...decoded };
        } else {
          values[key] = null;
          out.raw[def.addr] = { component, key, label: def.label, ok: false, status: res.status, hex: "" };
        }
      }
      if (target) Object.assign(target, values);
    };

    out.drive = {};
    out.remote = {};
    await readComponent("DriveUnit", out.drive);
    out.battery = {};
    await readComponent("Battery", out.battery);
    out.battery2 = {};
    await readComponent("Battery2", out.battery2);
    await readComponent("RemoteControl", out.remote);

    // ---- 3) Modus-Statistiken ----
    if (present.includes("DriveUnit")) {
      this.log("SYS", "Lese Unterstützungsmodus-Statistiken (RPC je ConfigId) …");
      out.modes = await this.readModeStatistics(out.drive.activeModes || null, out.drive.modeNames || null);
    }

    // ---- 4) Fehlerspeicher ----
    this.log("SYS", "Scanne Fehlerspeicher (RPC je Komponente) …");
    out.issues = await this.scanIssues(present);

    // ---- 5) Service-Termin ----
    if (out.remote && out.remote.serviceDue) {
      out.serviceDue = out.remote.serviceDue;
    }

    this.log(
      "SYS",
      `Auslesung abgeschlossen: ${out.components.length} Komponente(n), ` +
        `${out.modes.length} Modus-Slots, ${out.issues.length} Fehlerspeicher-Eintrag/Einträge.`
    );
    return out;
  }
}

// ==================== 10. EXPORTS (Browser + Node) =========================
const bes3Exports = {
  BES3_VENDOR_ID,
  BES3_PRODUCT_IDS,
  BES3_HOST_ADDRESS,
  BES3_BLOCK_OP,
  BES3_EP_IN,
  BES3_EP_OUT,
  BES3_KEEPALIVE_ADDR,
  Bes3MessageType,
  bes3StatusCodeName,
  bes3EncodeVarint,
  bes3ZigzagEncode,
  bes3ZigzagDecode,
  bes3ToHex,
  bes3HexToBytes,
  bes3BuildFrame,
  bes3BuildReadRequestFrame,
  bes3BuildRpcCallFrameWithArg,
  bes3ParseReadResponseFrame,
  bes3ParseNotifyMessage,
  bes3ReadVarintAt,
  bes3ParseFields,
  bes3DecodeField1Varint,
  bes3DecodeField1String,
  BES3_READ_PLAN,
  BES3_ISSUE_SCAN,
  bes3DecodePoint,
  bes3SpeedConfigKmh,
  bes3DecodeAssistModeStatistics,
  bes3EncodeAssistModeStatistics,
  bes3DecodeStringList,
  bes3EncodeStringList,
  bes3DecodeConfigIdList,
  bes3EncodeConfigIdList,
  bes3DecodeServiceDue,
  bes3EncodeServiceDue,
  bes3EncodeConfigIdArg,
  bes3DecodeConfigIdArg,
  Bes3DiagnosticCommand,
  bes3EncodeIssueCommandArg,
  bes3DecodeIssueReturn,
  bes3EncodeIssueReturn,
  bes3EncodeIssueCountReturn,
  bes3ModeKey,
  bes3CreateDemoData,
  bes3FormatIssueId,
  bes3IsPaddingPayload,
  bes3FindIssueCodeBlob,
  bes3ParseIssueCodeBytes,
  bes3ClassifyIssue,
  bes3DeriveDesignWh,
  BES3_ISSUE_CATALOG,
  Bes3MockTransport,
  Bes3WebUsbTransport,
  Bes3Engine
};

if (typeof module !== "undefined" && module.exports) {
  module.exports = bes3Exports;
} else if (typeof window !== "undefined") {
  window.Bes3 = bes3Exports;
}