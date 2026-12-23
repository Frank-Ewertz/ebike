"use strict";
/* =========================================================================
   selftest.cjs – Automatisierter Selbsttest für die DOM-freien Teile von
   app.js (Checksummen/CRC, RingBuffer, FrameAssembler, parseBoschFrame,
   Demo-Payloads, RE-Referenzsuche). Ausführen mit:  node selftest.cjs
   Exit-Code 0 = alles bestanden.
   ========================================================================= */
const assert = require("assert");
const A = require("./app.js");

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log("  OK  " + name);
    passed++;
  } catch (e) {
    console.error("  FEHLER  " + name + " → " + e.message);
    failed++;
  }
}

function bytesFromHex(hex) {
  return A.parseHexString(hex);
}

const CHECK = "313233343536373839"; // "123456789"
const cfg = JSON.parse(JSON.stringify(A.DEFAULT_PROTOCOL_MAP.frame));

console.log("== 1. Checksummen / CRC (Standard-Prüfwerte) ==");
test("CRC-8/SMBUS Checkwert 0xF4", () => assert.strictEqual(A.checksumValue("crc8", bytesFromHex(CHECK)), 0xf4));
test("CRC-16/CCITT-FALSE Checkwert 0x29B1", () => assert.strictEqual(A.checksumValue("crc16ccitt", bytesFromHex(CHECK)), 0x29b1));
test("CRC-16/XMODEM Checkwert 0x31C3", () => assert.strictEqual(A.checksumValue("crc16xmodem", bytesFromHex(CHECK)), 0x31c3));
test("CRC-16/MODBUS Checkwert 0x4B37", () => assert.strictEqual(A.checksumValue("crc16modbus", bytesFromHex(CHECK)), 0x4b37));
test("sum8 über 02 41 21 05", () => assert.strictEqual(A.checksumValue("sum8", bytesFromHex("024121 05")), 0x02 + 0x41 + 0x21 + 0x05));
test("xor8", () => assert.strictEqual(A.checksumValue("xor8", bytesFromHex("0F0F0F0A")), 0x05));
test("checksumSize none/sum8/crc16", () => {
  assert.strictEqual(A.checksumSize("none"), 0);
  assert.strictEqual(A.checksumSize("sum8"), 1);
  assert.strictEqual(A.checksumSize("crc16ccitt"), 2);
});

console.log("== 2. RingBuffer ==");
test("write/peek/read/skip", () => {
  const rb = new A.RingBuffer(16);
  rb.write(new Uint8Array([1, 2, 3, 4]));
  assert.strictEqual(rb.size, 4);
  assert.deepStrictEqual(Array.from(rb.peek(2)), [1, 2]);
  assert.strictEqual(rb.size, 4);
  assert.deepStrictEqual(Array.from(rb.read(3)), [1, 2, 3]);
  assert.strictEqual(rb.size, 1);
});
test("Overflow verwirft älteste Bytes", () => {
  const rb = new A.RingBuffer(4);
  rb.write(new Uint8Array([1, 2, 3, 4, 5, 6]));
  assert.strictEqual(rb.size, 4);
  assert.deepStrictEqual(Array.from(rb.read(4)), [3, 4, 5, 6]);
  assert.strictEqual(rb.overflow, 2);
});

console.log("== 3. FrameAssembler (framed) ==");
test("Frame-Rekonstruktion aus 5-Byte-Fragmenten", () => {
  const payload = new Uint8Array([89, 82, 0x0f, 0x11, 0x88, 0x13]);
  const frame = A.buildFrame(0x21, payload, cfg);
  const asm = new A.FrameAssembler(cfg);
  const frames = [];
  for (let i = 0; i < frame.length; i += 5) {
    frames.push(...asm.feed(frame.subarray(i, i + 5)));
  }
  assert.strictEqual(frames.length, 1);
  assert.ok(frames[0].crcOk, "Checksumme sollte gültig sein");
  assert.strictEqual(frames[0].cmd, 0x21);
  assert.deepStrictEqual(Array.from(frames[0].payload), Array.from(payload));
});
test("Müll vor dem Sync wird verworfen (Resynchronisation)", () => {
  const payload = new Uint8Array([1, 2, 3]);
  const frame = A.buildFrame(0x11, payload, cfg);
  const asm = new A.FrameAssembler(cfg);
  const junk = new Uint8Array([0xaa, 0xbb, 0xcc]);
  const frames = [...asm.feed(junk), ...asm.feed(frame)];
  const dropped = asm.takeDropped();
  assert.strictEqual(frames.length, 1);
  assert.strictEqual(frames[0].cmd, 0x11);
  assert.strictEqual(dropped.count, 3);
});
test("Kaputte Prüfsumme wird erkannt (Frame trotzdem lesbar)", () => {
  const payload = new Uint8Array([9, 9]);
  const frame = A.buildFrame(0x21, payload, cfg);
  frame[frame.length - 1] ^= 0xff; // Prüfsumme korrumpieren
  const asm = new A.FrameAssembler(cfg);
  const frames = asm.feed(frame);
  assert.strictEqual(frames.length, 1);
  assert.strictEqual(frames[0].crcOk, false);
  assert.deepStrictEqual(Array.from(frames[0].payload), [9, 9]);
});
test("Unsinniges Längenfeld → Frame wird verworfen", () => {
  const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  const cfgLen = Object.assign({}, cfg, { maxFrame: 64 });
  const frame = A.buildFrame(0x21, payload, cfgLen);
  frame[3] = 0xff; // LEN = 255 > maxFrame 64 → Resync
  const asm = new A.FrameAssembler(cfgLen);
  const frames = asm.feed(frame);
  assert.strictEqual(frames.length, 0);
  assert.ok(asm.takeDropped().count > 0);
});
test("CRC-16-MODBUS-Frame fließt korrekt durch", () => {
  const cfgMod = Object.assign({}, cfg, { checksum: "crc16modbus" });
  const payload = new Uint8Array([1, 2, 3, 4]);
  const frame = A.buildFrame(0x21, payload, cfgMod);
  const asm = new A.FrameAssembler(cfgMod);
  const frames = [];
  for (let i = 0; i < frame.length; i += 3) {
    frames.push(...asm.feed(frame.subarray(i, i + 3)));
  }
  assert.strictEqual(frames.length, 1);
  assert.ok(frames[0].crcOk);
});

console.log("== 4. FrameAssembler (raw/legacy) ==");
test("Legacy-0x82-Paket wird als Frame erkannt", () => {
  const cfgRaw = Object.assign({}, cfg, { mode: "raw" });
  const packet = new Uint8Array([0x82, 0x00, 89, 0x00, 0x00, 0x00, 0x00, 48, 0x00, 0xe4, 0x0e]);
  const asm = new A.FrameAssembler(cfgRaw);
  const frames = asm.feed(packet);
  assert.strictEqual(frames.length, 1);
  assert.strictEqual(frames[0].cmd, 0x82);
  assert.strictEqual(frames[0].payload[2], 89); // SoH-Offset (Legacy: gesamtes Paket)
});

console.log("== 5. parseBoschFrame (Demo-Payloads) ==");
const demos = A.buildDemoPayloads();
function assembleAndParse(cmdHex, map) {
  const useCfg = (map && map.frame) || cfg;
  const useMap = map || A.DEFAULT_PROTOCOL_MAP;
  const frame = A.buildFrame(parseInt(cmdHex, 16), demos[cmdHex], useCfg);
  const asm = new A.FrameAssembler(useCfg);
  const frames = [];
  for (let i = 0; i < frame.length; i += 4) {
    frames.push(...asm.feed(frame.subarray(i, i + 4)));
  }
  assert.strictEqual(frames.length, 1);
  assert.ok(frames[0].crcOk);
  return A.parseBoschFrame(frames[0], useMap);
}

test("0x21 Akku: SoH/SoC/Kapazität/Zyklen/Spannung/Temperatur", () => {
  const dec = assembleAndParse("0x21");
  assert.strictEqual(dec.name, "BATTERY_INFO");
  assert.strictEqual(dec.values.soh, 89);
  assert.strictEqual(dec.values.soc, 82);
  assert.ok(Math.abs(dec.values.remainWh - 460) < 1e-9);
  assert.ok(Math.abs(dec.values.designWh - 500) < 1e-9);
  assert.strictEqual(dec.values.cycles, 48);
  assert.ok(Math.abs(dec.values.voltage - 36.72) < 1e-9);
  assert.ok(Math.abs(dec.values.temp - 21.5) < 1e-9);
});
test("0x22 Einzelzellspannungen (10 Zellen)", () => {
  const dec = assembleAndParse("0x22");
  assert.strictEqual(dec.values.cellCount, 10);
  assert.strictEqual(dec.cells.length, 10);
  assert.ok(dec.cells.every((v) => v > 3.66 && v < 3.68));
});
test("0x23 Akku-Seriennummer (ASCII)", () => {
  const dec = assembleAndParse("0x23");
  assert.strictEqual(dec.values.serial, "BY21C4471100A");
});
test("0x31 Antrieb: Gesamtstrecke/Fahrzeiten", () => {
  const dec = assembleAndParse("0x31");
  assert.ok(Math.abs(dec.values.totalKm - 2840) < 1e-6);
  assert.strictEqual(dec.values.rideMin, 1080);
  assert.strictEqual(dec.values.assistMin, 120);
});
test("0x32 Radumfang & Unterstützungsstufen", () => {
  const dec = assembleAndParse("0x32");
  assert.strictEqual(dec.values.wheelMm, 2250);
  assert.deepStrictEqual(dec.profiles, { ECO: 55, TOUR: 115, eMTB: 170, TURBO: 250 });
});
test("0x33 Firmware/Hardware-Version", () => {
  const dec = assembleAndParse("0x33");
  assert.strictEqual(dec.values.fw, "1.9.4");
  assert.strictEqual(dec.values.hw, "3.1");
});
test("0x34 Fehlerspeicher aktiv + historisch mit Klartext", () => {
  const dec = assembleAndParse("0x34");
  assert.deepStrictEqual(dec.errors.active.map((e) => e.code), [503]);
  assert.deepStrictEqual(dec.errors.historic.map((e) => e.code), [530, 602, 423]);
  assert.ok(dec.errors.active[0].text.includes("Akku"));
  assert.ok(A.errorText(602).includes("Leitungsbruch"));
});
test("Unbekanntes Kommando → UNKNOWN mit Rohdaten", () => {
  const frame = A.buildFrame(0x77, new Uint8Array([1, 2, 3]), cfg);
  const asm = new A.FrameAssembler(cfg);
  const dec = A.parseBoschFrame(asm.feed(frame)[0], A.DEFAULT_PROTOCOL_MAP);
  assert.strictEqual(dec.known, false);
  assert.strictEqual(dec.name, "UNKNOWN");
});
test("Legacy-Raw-Frame 0x82 dekodiert alte Offsets", () => {
  const cfgRaw = Object.assign({}, cfg, { mode: "raw" });
  const packet = new Uint8Array([0x82, 0x00, 89, 0x00, 0x00, 0x00, 0x00, 48, 0x00, 0xe4, 0x0e]);
  const asm = new A.FrameAssembler(cfgRaw);
  const dec = A.parseBoschFrame(asm.feed(packet)[0], A.DEFAULT_PROTOCOL_MAP);
  assert.strictEqual(dec.values.soh, 89);
  assert.strictEqual(dec.values.cycles, 48);
  assert.ok(Math.abs(dec.values.voltage - 38.12) < 1e-9);
});

console.log("== 6. RE-Assistent ==");
test("Referenzwerte parsen (deutsche Schreibweisen)", () => {
  assert.deepStrictEqual(A.parseReferenceValues("82, 48, 2.840 km, 625,5"), [82, 48, 2840, 625.5]);
  assert.deepStrictEqual(A.parseReferenceValues("82 %, 48 Zyklen, 2.840 km"), [82, 48, 2840]);
});
test("Referenzsuche: u16le ×1 Offset-Vorschlag", () => {
  // 2840 = 0x0B18 (LE) an Payload-Offset 4
  const payload = new Uint8Array([1, 2, 3, 4, 0x18, 0x0b, 0x00, 0x00]);
  const frame = A.buildFrame(0x21, payload, cfg);
  const res = A.runReferenceSearch(A.bytesToHex(frame), [2840], {});
  const hit = res.hits.find((h) => h.off === 4 && h.type === "u16" && h.endian === "le" && h.scale === 1);
  assert.ok(hit, "Treffer bei Offset 4 (u16 LE ×1) erwartet");
  assert.strictEqual(hit.absOff, 8); // 4-Byte-Header + 4
  assert.ok(res.frames.length === 1 && res.frames[0].crcOk);
});
test("Referenzsuche: ×10-Skalierung (Rohwert 284 → 2840)", () => {
  // 284 = 0x011C (LE) an Payload-Offset 2 → map-scale 10
  const payload = new Uint8Array([0, 0, 0x1c, 0x01]);
  const frame = A.buildFrame(0x21, payload, cfg);
  const res = A.runReferenceSearch(A.bytesToHex(frame), [2840], {});
  assert.ok(res.hits.some((h) => h.off === 2 && h.scale === 10 && h.type === "u16"));
});
test("Referenzsuche: ×0.1-Skalierung (Rohwert 28400 → 2840)", () => {
  // 28400 = 0x6EF0 (LE) an Payload-Offset 2 → map-scale 0.1
  const payload = new Uint8Array([0, 0, 0xf0, 0x6e]);
  const frame = A.buildFrame(0x21, payload, cfg);
  const res = A.runReferenceSearch(A.bytesToHex(frame), [2840], {});
  assert.ok(res.hits.some((h) => h.off === 2 && h.scale === 0.1 && h.type === "u16"));
});
test("Referenzsuche: u32le ×0.001 (Meter)", () => {
  // 2840000 = 0x2B55C0 (LE) → map-scale 0.001
  const u32 = new Uint8Array([0xc0, 0x55, 0x2b, 0x00]);
  const frame = A.buildFrame(0x31, u32, cfg);
  const res = A.runReferenceSearch(A.bytesToHex(frame), [2840], {});
  assert.ok(res.hits.some((h) => h.off === 0 && h.scale === 0.001 && h.type === "u32"));
});
test("JSON-Session (usbLog) wird erkannt und zu Frames rekonstruiert", () => {
  const frame = A.buildFrame(0x21, demos["0x21"], cfg);
  const json = JSON.stringify({ usbLog: [{ direction: "RX", hex: A.bytesToHex(frame) }] });
  const res = A.runReferenceSearch(json, [89, 82, 48], {});
  assert.strictEqual(res.source, "json");
  assert.strictEqual(res.frames.length, 1);
  assert.ok(res.hits.some((h) => h.ref === 89 && h.off === 0 && h.type === "u8"));
  assert.ok(res.hits.some((h) => h.ref === 48 && h.off === 6 && h.type === "u16"));
});
test("ASCII-String-Scan findet Seriennummern-Kandidaten", () => {
  const frame = A.buildFrame(0x23, demos["0x23"], cfg);
  const res = A.runReferenceSearch(A.bytesToHex(frame), [13], {});
  assert.ok(res.strings.some((s) => s.text === "BY21C4471100A"));
});
test("Toleranz ±1 findet Nachbarwerte", () => {
  const payload = new Uint8Array([88, 1]); // 88 statt 89
  const frame = A.buildFrame(0x21, payload, cfg);
  const res = A.runReferenceSearch(A.bytesToHex(frame), [89], { tolerance: 1 });
  assert.ok(res.hits.some((h) => h.off === 0 && h.type === "u8"));
});
test("Timestamp-Zeilen werden nicht als Hex-Blobs gelesen", () => {
  const res = A.collectHexBlobs("12:34:56 [RX] Frame 0x21 · 12B Payload [17B] 02 41 21 0C 59");
  assert.strictEqual(res.blobs.length, 1);
  assert.deepStrictEqual(Array.from(res.blobs[0].bytes.slice(0, 4)), [0x02, 0x41, 0x21, 0x0c]);
});

console.log("== 7. Protokoll-Map-Normalisierung ==");
test("Overrides mischen sich robust in die Defaults", () => {
  const merged = A.normalizeProtocolMap({
    frame: { checksum: "crc8" },
    commands: { "0x21": { name: "X", label: "Y", endian: "le", fields: { soh: { off: 5, type: "u8", scale: 1, unit: "%", label: "SoH" } } } }
  });
  assert.strictEqual(merged.frame.checksum, "crc8");
  assert.strictEqual(merged.frame.mode, "framed");
  assert.strictEqual(merged.commands["0x21"].name, "X");
  assert.ok(merged.commands["0x34"]);
});
test("Kaputte/fehlende Overrides fallen auf Defaults zurück", () => {
  assert.strictEqual(A.normalizeProtocolMap(null).commands["0x21"].name, "BATTERY_INFO");
});

console.log("== 8. Neutraler Bericht & Demo-Pipeline (ohne DOM) ==");
test("getDefaultReport: neutraler Grundzustand ohne Fahrzeug-/Händlerdaten", () => {
  const rep = A.getDefaultReport();
  assert.strictEqual(rep.overview.totalDistanceKm, null);
  assert.strictEqual(rep.overview.batterySocPercent, null);
  assert.strictEqual(rep.overview.batterySohPercent, null);
  assert.strictEqual(rep.overview.chargeCycles, null);
  assert.strictEqual(rep.bike.brand, "");
  assert.strictEqual(rep.bike.ebikeId, "");
  assert.strictEqual(rep.bike.maxSupportSpeed, null);
  assert.deepStrictEqual([rep.dealer.name, rep.dealer.street, rep.dealer.email], ["", "", ""]);
  assert.strictEqual(rep.notes, "");
  assert.strictEqual(rep.statistics.totalDistanceKm, null);
  assert.strictEqual(rep.statistics.distanceByModeKm, null);
  assert.strictEqual(rep.statistics.modeEnergyKwh, null);
  assert.strictEqual(rep.statistics.activeHours, null);
  assert.strictEqual(rep.statistics.since, null);
});
test("fmtVal: neutrale Platzhalter für nicht ausgelesene Werte", () => {
  assert.strictEqual(A.fmtVal(null, "km"), "-- km");
  assert.strictEqual(A.fmtVal(undefined, "%"), "-- %");
  assert.strictEqual(A.fmtVal(null, "Wh/km"), "-- Wh/km");
  assert.strictEqual(A.fmtVal(0, "kWh"), "0,00 kWh");
  assert.strictEqual(A.fmtVal(123.4, "km"), "123,40 km");
});
test("0x35 Modus-Statistik: 6 Modi, Bilanzen, Start-Zeitpunkt", () => {
  const dec = assembleAndParse("0x35");
  assert.strictEqual(dec.name, "MODE_STATS");
  assert.ok(Math.abs(dec.values.distByMode.TURBO - 1567) < 1e-6);
  assert.ok(Math.abs(dec.values.distByMode.OFF - 52.8) < 1e-9);
  assert.ok(Math.abs(dec.values.energyByMode.TURBO - 16000) < 1e-6);
  assert.ok(Math.abs(dec.values.driveEnergyWh - 21000) < 1e-6);
  assert.ok(Math.abs(dec.values.nonDriveEnergyWh - 800) < 1e-6);
  assert.strictEqual(dec.values.activeMin, 120);
  assert.strictEqual(dec.values.totalMin, 1080);
  assert.ok(dec.values.since.startsWith("2023-03-15"));
});
test("0x36 Fahrzeugidentifikation (strlist)", () => {
  const dec = assembleAndParse("0x36");
  assert.strictEqual(dec.name, "BIKE_INFO");
  assert.strictEqual(dec.values.brand, "GENERIC");
  assert.strictEqual(dec.values.model, "Demo Model");
  assert.strictEqual(dec.values.productLine, "Demo Line");
  assert.strictEqual(dec.values.ebikeId, "DEMO-ID-0001");
  assert.strictEqual(dec.values.batteryLockNumber, "LOCK-000001");
});
test("0x32 zusätzlich: max. Unterstützungsgeschwindigkeit", () => {
  const dec = assembleAndParse("0x32");
  assert.strictEqual(dec.values.maxSpeedKmh, 25);
});
test("Demo-Pipeline füllt den neutralen Bericht komplett (Report + Statistiken)", () => {
  A.appState.report = A.getDefaultReport();
  A.resetDiagState();
  const demosDet = A.buildDemoPayloads();
  for (const key of ["0x21", "0x22", "0x23", "0x31", "0x32", "0x33", "0x34", "0x35", "0x36"]) {
    const frame = A.buildFrame(parseInt(key, 16), demosDet[key], cfg);
    const asm = new A.FrameAssembler(cfg);
    const frames = [];
    for (let i = 0; i < frame.length; i += 4) frames.push(...asm.feed(frame.subarray(i, i + 4)));
    const dec = A.parseBoschFrame(frames[0], A.DEFAULT_PROTOCOL_MAP);
    A.applyDecodedFrame(dec);
  }
  const rep = A.appState.report;
  // Tab 1 (Übersicht)
  assert.strictEqual(rep.overview.batterySohPercent, 89);
  assert.strictEqual(rep.overview.batterySocPercent, 82);
  assert.strictEqual(rep.overview.chargeCycles, 48);
  assert.ok(Math.abs(rep.overview.totalDistanceKm - 2840) < 1e-6);
  // Tab 3 (Systemdaten)
  assert.strictEqual(rep.bike.brand, "GENERIC");
  assert.strictEqual(rep.bike.ebikeId, "DEMO-ID-0001");
  assert.strictEqual(rep.bike.maxSupportSpeed, 25);
  assert.ok(rep.overview.softwareVersion.startsWith("FW v"));
  // Tab 2 (Statistiken je Modus)
  assert.ok(Math.abs(rep.statistics.distanceByModeKm.TURBO - 1567) < 1e-6);
  assert.ok(Math.abs(rep.statistics.totalDistanceKm - 2840) < 1e-6);
  assert.ok(Math.abs(rep.statistics.modeEnergyKwh - 21.78) < 1e-9);
  assert.ok(Math.abs(rep.statistics.driveEnergyKwh - 21) < 1e-9);
  assert.ok(Math.abs(rep.statistics.nonDriveEnergyKwh - 0.8) < 1e-9);
  assert.ok(Math.abs(rep.statistics.totalEnergyKwh - 21.8) < 1e-9);
  assert.strictEqual(rep.statistics.activeHours, 2);
  assert.strictEqual(rep.statistics.totalHours, 18);
  assert.ok(typeof rep.statistics.since === "string" && rep.statistics.since.length > 5);
  assert.strictEqual(rep.overview.errorSummary, "1 aktiv · 3 historisch");
  // Fehler-Klartexte vorhanden
  assert.strictEqual(A.appState.diag.errors.active[0].code, 503);
});
test("resetDiagState leert alle Live-Werte", () => {
  A.resetDiagState();
  assert.strictEqual(A.appState.diag.battery.soh, null);
  assert.strictEqual(A.appState.diag.battery.serial, null);
  assert.strictEqual(A.appState.diag.system.totalKm, null);
  assert.deepStrictEqual(A.appState.diag.errors, { active: [], warnings: [], infos: [], historic: [] });
  assert.strictEqual(A.appState.diag.lastUpdate, null);
});
test("Zufalls-Demo (randomize): alle Frames CRC-gültig und bekannt", () => {
  const rnd = A.buildDemoPayloads(true);
  const keys = Object.keys(rnd);
  assert.ok(keys.length >= 9, "mind. 9 Demo-Kommandos erwartet");
  for (const key of keys) {
    const frame = A.buildFrame(parseInt(key, 16), rnd[key], cfg);
    const asm = new A.FrameAssembler(cfg);
    const frames = [];
    for (let i = 0; i < frame.length; i += 4) frames.push(...asm.feed(frame.subarray(i, i + 4)));
    assert.strictEqual(frames.length, 1, key);
    assert.ok(frames[0].crcOk, key);
    const dec = A.parseBoschFrame(frames[0], A.DEFAULT_PROTOCOL_MAP);
    assert.ok(dec.known, key);
  }
});

console.log("== 9. Echtes BES3-Protokoll (bes3.js, MCSP/MessageBus) ==");
const B = require("./bes3.js");
test("Read-Request-Frame korrekt aufgebaut (0x30-Block, 0x0E10-Quelle, Ziel-MSB)", () => {
  const f = Array.from(B.bes3BuildReadRequestFrame(216, 3));
  assert.deepStrictEqual(f, [0x30, 0x05, 0x0e, 0x10, 0x80, 0xd8, 0x03]);
});
test("Antwort-Frame-Roundtrip (implizit SUCCESS, Payload-Extraktion)", () => {
  // src=0x00D8 (Adresse 216), dst=0x8E10 (implizit SUCCESS), READ_RESPONSE seq 3
  const resp = Uint8Array.from([0x30, 0x07, 0x00, 0xd8, 0x8e, 0x10, 0x13, 0x08, 0x5f]);
  const p = B.bes3ParseReadResponseFrame(resp);
  assert.ok(p, "Frame muss geparst werden");
  assert.strictEqual((p.addrHigh << 8) | p.addrLow, 216);
  assert.strictEqual(p.type, B.Bes3MessageType.READ_RESPONSE);
  assert.strictEqual(p.seq, 3);
  assert.ok(p.ok);
  assert.deepStrictEqual(Array.from(p.payload), [0x08, 0x5f]);
});
test("Antwort mit explizitem Statusbyte (Ziel-MSB klar) → DENIED", () => {
  const resp = Uint8Array.from([0x30, 0x06, 0x00, 0xd8, 0x0e, 0x10, 0x13, 0x06]);
  const p = B.bes3ParseReadResponseFrame(resp);
  assert.ok(p);
  assert.strictEqual(p.ok, false);
  assert.strictEqual(p.statusName, "DENIED");
  assert.strictEqual(p.payload.length, 0);
});
test("NotifyMessage-Erkennung (Quell-MSB gesetzt, keine Diagnoseantwort)", () => {
  const notify = Uint8Array.from([0x30, 0x04, 0x80, 0x2a, 0x00, 0x01]);
  assert.strictEqual(B.bes3ParseReadResponseFrame(notify), null);
  const n = B.bes3ParseNotifyMessage(notify);
  assert.ok(n && n.addr === 42);
});
test("Typdekodierung: SoH/Spannung/Zyklen (uint + normFactor)", () => {
  assert.strictEqual(B.bes3DecodeField1Varint([0x08, 0x5f]), 95);
  assert.strictEqual(B.bes3DecodeField1Varint([0x08, 0xa8, 0xb1, 0x02]), 39080);
  assert.strictEqual(B.bes3DecodePoint({ kind: "norm", factor: 1000 }, [0x08, 0xa8, 0xb1, 0x02]).value, 39.08);
  assert.strictEqual(B.bes3DecodePoint({ kind: "norm", factor: 10 }, [0x08, 0x87, 0x01]).value, 13.5);
});
test("Typdekodierung: signed normFactor mit zigzag (Temperatur)", () => {
  assert.strictEqual(B.bes3DecodePoint({ kind: "norm", factor: 10, signed: true }, [0x08, 0xae, 0x03]).value, 21.5);
  assert.strictEqual(B.bes3DecodePoint({ kind: "norm", factor: 10, signed: true }, [0x08, 0x6d]).value, -5.5);
});

test("Typdekodierung: String + ODOMETER-Varint (1022389 m)", () => {
  const dec = B.bes3DecodePoint({ kind: "string" }, [0x0a, 0x07, 0x31, 0x39, 0x2e, 0x35, 0x34, 0x2e, 0x30]);
  assert.strictEqual(dec.value, "19.54.0");
  assert.strictEqual(B.bes3DecodeField1Varint([0x08, 0xb5, 0xb3, 0x3e]), 1022389);
});
test("AssistModeStatisticsNullable (Umschlag + Distanz/Energie)", () => {
  const s = B.bes3DecodeAssistModeStatistics([0x0a, 0x07, 0x08, 0xa2, 0x99, 0x06, 0x10, 0xe8, 0x02]);
  assert.strictEqual(s.distance, 101538);
  assert.strictEqual(s.consumedEnergy, 360);
});
test("String-/ConfigId-Listen (Modi-Namen & ConfigIds, Encode-Roundtrip)", () => {
  const names = B.bes3DecodeStringList([0x0a, 0x03, 0x4f, 0x46, 0x46, 0x0a, 0x03, 0x45, 0x43, 0x4f]);
  assert.deepStrictEqual(names, ["OFF", "ECO"]);
  const ids = B.bes3DecodeConfigIdList([0x0a, 0x0c, 0x0a, 0x0a, 0x41, 0x31, 0x30, 0x30, 0x4d, 0x30, 0x30, 0x30, 0x34, 0x30]);
  assert.deepStrictEqual(ids, ["A100M00040"]);
  const roundtrip = B.bes3DecodeConfigIdList(B.bes3EncodeConfigIdList(["A100MAAAA0", "A100MSPIC7"]));
  assert.deepStrictEqual(roundtrip, ["A100MAAAA0", "A100MSPIC7"]);
});
test("ServiceDue (zigzag-Timestamp + Odometer, Encode-Roundtrip)", () => {
  const odo = 1300000;
  const ts = 1788220800;
  const decoded = B.bes3DecodeServiceDue(B.bes3EncodeServiceDue(ts, odo));
  assert.strictEqual(decoded.odometerM, odo);
  assert.strictEqual(decoded.timestamp, ts);
});
test("Fehlerspeicher: Argument-Kodierung + Return-Dekodierung (zigzag-Timestamp)", () => {
  assert.deepStrictEqual(B.bes3EncodeIssueCommandArg(B.Bes3DiagnosticCommand.GET_ISSUE_COUNT, 0), [0x08, 0x04]);
  assert.deepStrictEqual(B.bes3EncodeIssueCommandArg(B.Bes3DiagnosticCommand.READ_ISSUE_BY_NUMBER, 2), [0x08, 0x05, 0x18, 0x02]);
  const ret = B.bes3EncodeIssueReturn(620, 1763202600, 2);
  const d = B.bes3DecodeIssueReturn(ret);
  assert.strictEqual(d.issueId, 620);
  assert.strictEqual(d.timestamp, 1763202600);
  assert.strictEqual(d.activationCount, 2);
  const cnt = B.bes3DecodeIssueReturn(B.bes3EncodeIssueCountReturn(1));
  assert.strictEqual(cnt.entryCount, 1);
});
test("bes3ModeKey: Modusnamen → Dashboard-Schlüssel", () => {
  assert.strictEqual(B.bes3ModeKey("OFF"), "OFF");
  assert.strictEqual(B.bes3ModeKey("TOUR+"), "TOUR+");
  assert.strictEqual(B.bes3ModeKey("eMTB+"), "eMTB");
  assert.strictEqual(B.bes3ModeKey("TURBO"), "TURBO");
  assert.strictEqual(B.bes3ModeKey("Dynamisch"), "ANDERE");
});

// ---- Asynchrone Tests (Mock-Engine / applyBes3Result) ----
const asyncTests = [];
function asyncTest(name, fn) {
  asyncTests.push({ name, fn });
}

asyncTest("Mock-Engine End-to-End: komplette Diagnose-Auslesung", async () => {
  const data = B.bes3CreateDemoData();
  const mock = new B.Bes3MockTransport(data, () => {});
  const engine = new B.Bes3Engine(mock, () => {});
  await mock.open();
  const res = await engine.readDashboard();
  // Komponenten: DriveUnit/Battery/RemoteControl vorhanden, Rest nicht
  assert.ok(res.components.includes("DriveUnit"));
  assert.ok(res.components.includes("Battery"));
  assert.ok(res.components.includes("RemoteControl"));
  assert.ok(!res.components.includes("Battery2"));
  assert.ok(!res.components.includes("HeadUnit"));
  // Akku (Slot 1) mit Protobuf-Skalierungen
  assert.strictEqual(res.battery.soh, 95);
  assert.strictEqual(res.battery.soc, 78);
  assert.strictEqual(res.battery.voltage, 39.08);
  assert.strictEqual(res.battery.temp, 21.5);
  assert.strictEqual(res.battery.remainWh, 498.1);
  assert.strictEqual(res.battery.cycles, 13.5);
  assert.strictEqual(res.battery.capacityAh, 20);
  assert.strictEqual(res.battery.serial, "DEMO-SERIAL-BAT-0002");
  // Antrieb
  assert.strictEqual(res.drive.odometerM, 1022389);
  assert.strictEqual(res.drive.wheelMm, 2340);
  assert.strictEqual(res.drive.powerOnH, 143);
  assert.strictEqual(res.drive.supportH, 34);
  assert.strictEqual(res.drive.brand, "Demo Bikes");
  assert.strictEqual(res.drive.bikeId, "DEMO-BIKE-0001");
  assert.strictEqual(res.drive.maxAssistKmh, 25);
  // Modi mit Statistiken: OFF + 3 aktive ConfigIds (leerer deaktivierter
  // Slot "TURBO" ohne Namen wird – wie im Referenzprojekt – übersprungen)
  assert.strictEqual(res.modes.length, 4);
  const eco = res.modes.find((m) => m.name === "ECO");
  assert.ok(eco && eco.distanceM === 101538 && eco.energyWh === 360);
  const off = res.modes.find((m) => m.name === "OFF");
  assert.ok(off && off.distanceM === 11773 && off.energyWh === 0);
  const emtb = res.modes.find((m) => m.name === "eMTB+");
  assert.ok(emtb && emtb.distanceM === 143593 && emtb.energyWh === 1859);
  // Fehlerspeicher (Demo: 504000 = Warnung) + Service
  assert.strictEqual(res.issues.length, 1);
  assert.strictEqual(res.issues[0].component, "DriveUnit");
  assert.strictEqual(res.issues[0].code, "504000");
  assert.strictEqual(res.issues[0].severity, "WARNING");
  assert.strictEqual(res.issues[0].activationCount, 2);
  assert.ok(res.serviceDue && res.serviceDue.odometerM === 1300000);
});

asyncTest("Engine-Retry: verlorene Antwort wird im 2. Versuch gelesen", async () => {
  const data = B.bes3CreateDemoData();
  const mock = new B.Bes3MockTransport(data, () => {});
  mock.dropNextResponse = 1;
  const engine = new B.Bes3Engine(mock, () => {});
  const res = await engine.readPoint(216);
  assert.strictEqual(res.status, "ok");
  assert.strictEqual(B.bes3DecodeField1Varint(res.payload), 95);
});

asyncTest("applyBes3Result füllt das Berichtsmodell aus BES3-Ergebnis (ohne DOM)", async () => {
  A.appState.report = A.getDefaultReport();
  A.resetDiagState();
  const data = B.bes3CreateDemoData();
  const mock = new B.Bes3MockTransport(data, () => {});
  const engine = new B.Bes3Engine(mock, () => {});
  const res = await engine.readDashboard();
  A.applyBes3Result(res);
  const rep = A.appState.report;
  // Tab 1: Übersicht
  assert.strictEqual(rep.overview.batterySohPercent, 95);
  assert.strictEqual(rep.overview.batterySocPercent, 78);
  assert.strictEqual(rep.overview.chargeCycles, 13.5); // Dezimalzyklen (Rohwert 135 ÷ 10)
  assert.strictEqual(rep.overview.voltageV, "39,08");
  assert.ok(Math.abs(rep.overview.totalDistanceKm - 1022.39) < 0.01);
  assert.ok(Math.abs(rep.overview.serviceIntervalKm - 277.61) < 0.01);
  assert.ok(rep.overview.softwareVersion.startsWith("Antrieb FW v19.54.0"));
  // Akku-Kapazitäten (Voll-Ladekapazität 0x00B4, Nennkapazität 0x00E2, Design-Ableitung)
  assert.strictEqual(A.appState.diag.battery.fullChargeWh, 726);
  assert.strictEqual(A.appState.diag.battery.capacityAh, 20);
  assert.strictEqual(A.appState.diag.battery.designWh, 750); // aus "PowerTube 750"
  // Tab 3: Systemdaten
  assert.strictEqual(rep.bike.brand, "Demo Bikes");
  assert.strictEqual(rep.bike.ebikeId, "DEMO-BIKE-0001");
  assert.strictEqual(rep.bike.maxSupportSpeed, 25);
  assert.strictEqual(rep.bike.productLine, "Performance Line CX");
  assert.strictEqual(rep.bike.batteryLockNumber, "M000002");
  // Tab 2: Statistiken je Modus (TURBO-Demo = 455,19 km TOUR+)
  assert.ok(Math.abs(rep.statistics.distanceByModeKm["TOUR+"] - 455.19) < 0.01);
  assert.strictEqual(rep.statistics.modeEnergyKwh, 5.02); // 5021 Wh gerundet
  assert.strictEqual(rep.statistics.totalHours, 143);
  assert.strictEqual(rep.statistics.activeHours, 34);
  // Fehlerspeicher: 504000 = WARNING → Warnungen-Bucket (keine aktive Störung)
  assert.strictEqual(A.appState.diag.errors.active.length, 0);
  assert.strictEqual(A.appState.diag.errors.warnings.length, 1);
  assert.strictEqual(A.appState.diag.errors.warnings[0].code, "504000");
  assert.ok(A.appState.diag.errors.warnings[0].src.includes("DriveUnit"));
  assert.strictEqual(A.appState.diag.battery.serial, "DEMO-SERIAL-BAT-0002");
  assert.strictEqual(A.appState.diag.battery.designAh, 20);
  assert.strictEqual(A.appState.diag.system.totalKm, 1022.39);
  assert.strictEqual(A.appState.bes3, res);
});

// ---- Live-Kalibrierung (E-Bike-Test) und Issue-Filter ----
asyncTest("Live-Kalibrierung: korrigierte Battery-Register (0x008B/0x0096/0x0092/0x00B4/0x00E2)", async () => {
  const data = B.bes3CreateDemoData();
  // Reale Rohwerte aus dem E-Bike-Test (Protobuf Feld 1, Varint):
  data.points[136] = [0x08, 53];                                  // SoC 53 %
  data.points[216] = [0x08, 97];                                  // SoH 97 %
  data.points[139] = [0x08, ...B.bes3EncodeVarint(458)];          // 0x008B: 458 ÷ 10 → 45,8 Zyklen
  data.points[150] = [0x08, ...B.bes3EncodeVarint(129)];          // 0x0096: 129 ÷ 10 → 12,9 °C
  data.points[140] = [0x08, ...B.bes3EncodeVarint(37750)];        // Spannung 37.750 mV → 37,75 V
  data.points[146] = [0x08, ...B.bes3EncodeVarint(3736)];         // 0x0092: 3736 ÷ 10 → 373,6 Wh
  data.points[180] = [0x08, ...B.bes3EncodeVarint(7454)];         // 0x00B4: 7454 ÷ 10 → 745,4 Wh
  data.points[226] = [0x08, ...B.bes3EncodeVarint(2067)];         // 0x00E2: 2067 ÷ 100 → 20,67 Ah
  data.points[155] = [0x0a, ...B.bes3EncodeVarint(13), ...Array.from("PowerTube 750").map((c) => c.charCodeAt(0))];
  data.issues = { DriveUnit: [], Battery: [], RemoteControl: [] };

  const mock = new B.Bes3MockTransport(data, () => {});
  const engine = new B.Bes3Engine(mock, () => {});
  const res = await engine.readDashboard();
  assert.strictEqual(res.battery.cycles, 45.8);
  assert.strictEqual(res.battery.temp, 12.9);
  assert.strictEqual(res.battery.remainWh, 373.6);
  assert.strictEqual(res.battery.fullChargeWh, 745.4);
  assert.strictEqual(res.battery.capacityAh, 20.67);
  assert.strictEqual(res.battery.soc, 53);
  assert.strictEqual(res.battery.soh, 97);
  assert.strictEqual(res.battery.voltage, 37.75);

  // Design-Kapazität: aus Produktname "PowerTube 750" → 750 Wh (Vorrang vor Ah × 36,28)
  assert.strictEqual(B.bes3DeriveDesignWh(res.battery.product, res.battery.capacityAh), 750);
  // Fallback über Nennkapazität: 20,67 Ah × 36,28 → 750 Wh (gerundet)
  assert.strictEqual(B.bes3DeriveDesignWh("", 20.67), 750);

  // In den Bericht übernehmen (ohne DOM)
  A.appState.report = A.getDefaultReport();
  A.resetDiagState();
  A.applyBes3Result(res);
  assert.strictEqual(A.appState.diag.battery.cycles, 45.8);
  assert.strictEqual(A.appState.diag.battery.temp, 12.9);
  assert.strictEqual(A.appState.diag.battery.fullChargeWh, 745.4);
  assert.strictEqual(A.appState.diag.battery.designWh, 750);
  assert.strictEqual(A.appState.report.overview.chargeCycles, 45.8);
});

asyncTest("Issue-Filter: Null-Slots herausfiltern, 530007 (LED Remote) als Info", async () => {
  const data = B.bes3CreateDemoData();
  data.issues = { DriveUnit: [], Battery: [], RemoteControl: [] };
  // DriveUnit: 2 Einträge gemeldet, beide 24-Null-Byte-Slots (wie Frame 0x50)
  const origHandle = data.handleRpc;
  data.handleRpc = (addr, arg) => {
    if (addr === 4229) {
      const cmd = arg.length >= 2 && arg[0] === 0x08 ? arg[1] : null;
      if (cmd === B.Bes3DiagnosticCommand.GET_ISSUE_COUNT) return B.bes3EncodeIssueCountReturn(2);
      const k = arg.length > 2 && arg[2] === 0x18 ? B.bes3ReadVarintAt(arg, 3).value : 0;
      return new Array(24).fill(0); // Null-Slots
    }
    return origHandle(addr, arg);
  };
  // RemoteControl: echter Code 530007 (issueId 0x530007 = 5439495)
  data.issues.RemoteControl = [{ id: 0x530007, ts: 1763202600, count: 1 }];

  const mock = new B.Bes3MockTransport(data, () => {});
  const engine = new B.Bes3Engine(mock, () => {});
  const res = await engine.readDashboard();
  const rcIssues = res.issues.filter((i) => i.component === "RemoteControl");
  const duIssues = res.issues.filter((i) => i.component === "DriveUnit");
  assert.strictEqual(duIssues.length, 0); // Null-Slots gefiltert, kein 1253376
  assert.strictEqual(rcIssues.length, 1);
  assert.strictEqual(rcIssues[0].code, "530007");
  assert.strictEqual(rcIssues[0].severity, "INFO");
  // Direkte Unit-Checks
  assert.strictEqual(B.bes3FormatIssueId(5439495), "530007");
  assert.strictEqual(B.bes3IsPaddingPayload(new Array(24).fill(0)), true);
  assert.strictEqual(B.bes3IsPaddingPayload([0x08, 0x5f]), false);
  const blob = B.bes3ParseIssueCodeBytes([0x50, 0x00, 0x00, 0x00, 0x53, 0x00, 0x07, 0x00]);
  assert.ok(blob && blob.componentId === 0x50 && blob.code === "530007");

  // In den Bericht: nur Info-Hinweis, „Genereller Zustand" bleibt in Ordnung
  A.appState.report = A.getDefaultReport();
  A.resetDiagState();
  A.applyBes3Result(res);
  assert.strictEqual(A.appState.diag.errors.active.length, 0);
  assert.strictEqual(A.appState.diag.errors.infos.length, 1);
  assert.strictEqual(A.appState.diag.errors.infos[0].code, "530007");
  assert.strictEqual(A.appState.report.overview.generalStatus, "Alles in Ordnung");
  assert.strictEqual(A.appState.report.overview.errorSummary, "1 Info");
});

(async () => {
  for (const t of asyncTests) {
    try {
      await t.fn();
      console.log("  OK  " + t.name);
      passed++;
    } catch (e) {
      console.error("  FEHLER  " + t.name + " → " + (e && e.message ? e.message : e));
      failed++;
    }
  }
  console.log("");
  console.log(`Ergebnis: ${passed} bestanden, ${failed} fehlgeschlagen.`);
  process.exit(failed > 0 ? 1 : 0);
})();
