/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 * 
 * proUSB Card Encoders & Decoders
 * Implementation of the verified proUSB record layouts:
 * - 16 bytes raw payload (CardInfo.CardData)
 * - 20 bytes on card (including 4-byte trailer calculated by reader)
 * - 13 vendor-documented card families; 0x90 is an experimental Appointment extension
 */

import {
  ProUsbCardType,
  CardValidityWindow,
  DecodedProUsbCard,
  PROUSB_CARD_TYPES,
} from './types';
import { toHex, fromHex } from '../protocol/frames';

const DEFAULT_SITE_HIGH = 0x12;
const DEFAULT_SITE_LOW = 0x24b6; // Standard site code matching CardLock.mdb

/**
 * Packs date/time into 3 bytes (verified against real CardLock.mdb records):
 * byte 0: (((year - 2009) & 0x0F) << 4) | (month & 0x0F)
 * byte 1: ((day & 0x1F) << 3) | ((hour >> 2) & 0x07)
 * byte 2: ((hour & 0x03) << 6) | (minute & 0x3F)
 *
 * Evidence (GuestInfo.ComeTime ↔ CardInfo.CardData):
 *   2015-05-27 12:21 -> 65 DB 15   (2015 - 2009 = 6)
 *   2017-09-11 11:18 -> 89 5A D2   (2017 - 2009 = 8)
 *   2022-04-06 21:31 -> D4 35 5F   (2022 - 2009 = 13)
 *   2023-12-12 12:28 -> EC 63 1C   (2023 - 2009 = 14)
 *   2026-10-25 09:24 -> 1A CA 58   (2026 - 2009 = 17 -> 1)
 */
function packDateTime(year: number, month: number, day: number, hour: number, minute: number): [number, number, number] {
  const yy = (year - 2009) & 0x0f;
  const mm = Math.min(Math.max(month, 1), 12);
  const dd = Math.min(Math.max(day, 1), 31);
  const hh = Math.min(Math.max(hour, 0), 23);
  const mi = Math.min(Math.max(minute, 0), 59);

  const b0 = ((yy & 0x0f) << 4) | (mm & 0x0f);
  const b1 = ((dd & 0x1f) << 3) | ((hh >> 2) & 0x07);
  const b2 = ((hh & 0x03) << 6) | (mi & 0x3f);

  return [b0, b1, b2];
}

/** First year representable in the 4-bit year field (`(year - 2009) & 0x0F`). */
const YEAR_BASE = 2009;
/** The year field repeats every 16 years. */
const YEAR_SPAN = 16;

/**
 * Resolves the 4-bit year nibble around a reference year.
 *
 * The format only stores `(year - 2009) & 0x0F`, so every 16 years the same
 * nibble comes back (2026 and 2042 are both `1`). We pick the latest candidate
 * that is not more than one year in the future of `refYear`: a card read in
 * 2026 decodes as 2026 (not 2010), a genuine 2015 card still decodes as 2015,
 * and as long as clocks keep moving forward the resolution keeps working.
 */
function resolveYear(nibble: number, refYear: number): number {
  const base = YEAR_BASE + (nibble & 0x0f);
  let best = base;
  for (let k = -1; k <= 3; k += 1) {
    const candidate = base + k * YEAR_SPAN;
    if (candidate <= refYear + 1 && candidate > best - 1) best = candidate;
  }
  return best;
}

/**
 * Resolves the 4-bit year nibble of an **expiry** field: the first candidate
 * that is not before the start year, so a stay never ends before it begins.
 */
function resolveYearAtLeast(nibble: number, notBeforeYear: number): number {
  const base = YEAR_BASE + (nibble & 0x0f);
  let year = base;
  while (year < notBeforeYear) year += YEAR_SPAN;
  return year;
}

export interface DecodedStamp {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

/**
 * Unpacks the 3 date/time bytes into components, exactly as `proRFL.dll` writes
 * them (`packDateTime` above).
 *
 * Returns `null` instead of inventing `1` when the field cannot be a real date
 * (`month = 0`, `day = 0`, `minute = 62`…). This is what makes the reading
 * honest: a random system-card trailer is reported as "no date", never as
 * "2025/0/1 0:0:0" or "30 décembre 1899".
 *
 * @param opts.notBeforeYear when set, the year is resolved at or after that
 *   year (used for expiry fields, resolved relative to the start date).
 */
function unpackStamp(
  b0: number,
  b1: number,
  b2: number,
  opts: { refYear: number; notBeforeYear?: number },
): DecodedStamp | null {
  const month = b0 & 0x0f;
  const day = (b1 >> 3) & 0x1f;
  const hour = ((b1 & 0x07) << 2) | ((b2 >> 6) & 0x03);
  const minute = b2 & 0x3f;
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59) return null;

  const nibble = (b0 >> 4) & 0x0f;
  const year = opts.notBeforeYear !== undefined
    ? resolveYearAtLeast(nibble, opts.notBeforeYear)
    : resolveYear(nibble, opts.refYear);

  return { year, month, day, hour, minute };
}

function stampToValidity(start: DecodedStamp, end: DecodedStamp | null): CardValidityWindow {
  const tail = end ?? start;
  return {
    startYear: start.year,
    startMonth: start.month,
    startDay: start.day,
    startHour: start.hour,
    startMinute: start.minute,
    endYear: tail.year,
    endMonth: tail.month,
    endDay: tail.day,
    endHour: tail.hour,
    endMinute: tail.minute,
  };
}

function pseudoRand(seed: number): number {
  return ((seed * 1103515245 + 12345) & 0x7fffffff) & 0xff;
}

/**
 * Three random bytes for the system-card trailer.
 *
 * `ResetCard` in `proRFL.dll` fills bytes [13..15] with three `rand() & 0xFF`
 * calls. It is pure padding: the reader/lock never interprets it as a date or
 * a checksum. The `29 23 BE` seen on old cards is simply the first three values
 * of the unseeded libc sequence, which is why several cards share it.
 */
function randomTail(): [number, number, number] {
  const bytes = new Uint8Array(3);
  const cryptoRef = (globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => void } }).crypto;
  if (cryptoRef?.getRandomValues) {
    cryptoRef.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  return [bytes[0], bytes[1], bytes[2]];
}

/** Building identifiers are 0-15; Guest/Floor cards store BldNo in byte [7]. */
export const MAX_CARDLOCK_BUILDING = 0x0f;
/** Floor numbers are 0-127; Guest/Floor card layouts store the floor in byte [6]. */
export const MAX_CARDLOCK_FLOOR = 0x7f;

/**
 * Rejects an identifier that the card layout cannot hold instead of silently
 * masking it. Masking is dangerous here: `16 & 0x0f === 0` would turn an
 * out-of-range building into the wildcard "all buildings" value.
 */
function assertCardLockNumber(value: number, max: number, label: string): number {
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new Error(`${label} invalide : ${value}. Valeurs admises : 0 à ${max}.`);
  }
  return value;
}

export interface EncodeGuestCardParams {
  roomNumber: string; // e.g. "101", "205", "1-101"
  buildingNo?: number;
  floorNo?: number;
  cardIndex?: number; // 0..15 (defaults to 1)
  validity: CardValidityWindow;
  options?: {
    allowDeadbolt?: boolean;
    coverCardsBefore?: boolean;
    openPublicDoor?: boolean;
  };
  siteCodeLow?: number;
}

/**
 * Encodes a verified proUSB Guest Card (0x60 family)
 * Hardware-verified match against [WalkIn]1-101 (ID 2):
 * C9 12 24 B6 E3 81 81 01 01 62 65 DB 15 65 E3 00
 */
export function encodeGuestCard(params: EncodeGuestCardParams): Uint8Array {
  // Expert hôtelier: expiration never before creation
  const startMs = new Date(params.validity.startYear, params.validity.startMonth - 1, params.validity.startDay, params.validity.startHour).getTime();
  const endMs = new Date(params.validity.endYear, params.validity.endMonth - 1, params.validity.endDay, params.validity.endHour).getTime();
  if (endMs <= startMs) throw new Error("Régle métier : expiration avant début d'accès.");
  if ((endMs - startMs) > 365 * 24 * 3600 * 1000) throw new Error("Régle hôtel : carte client > 365 jours.");

  const card = new Uint8Array(16);
  const cleanRoom = params.roomNumber.replace(/^[0-9]+-/, '');
  const roomNum = parseInt(cleanRoom, 10) || 101;
  const floorNo = assertCardLockNumber(params.floorNo ?? Math.floor(roomNum / 100), MAX_CARDLOCK_FLOOR, 'Numéro d’étage');
  const buildingNo = assertCardLockNumber(params.buildingNo ?? 1, MAX_CARDLOCK_BUILDING, 'Numéro de bâtiment');
  const roomMod = roomNum % 100;
  const index = (params.cardIndex ?? 1) & 0x0f;

  card[0] = 0xc9; // Constant magic
  card[1] = DEFAULT_SITE_HIGH; // 0x12

  const siteLow = (params.siteCodeLow ?? DEFAULT_SITE_LOW) & 0x3fff;
  // Site code is stored BIG-ENDIAN on the card: 0x24B6 -> "24 B6"
  // (verified against CardInfo ID 2: C9 12 24 B6 ...)
  // Never OR extra flags into these two bytes: the lock compares the whole
  // 16-bit site code and would answer "not a card for this system".
  card[2] = (siteLow >> 8) & 0xff;
  card[3] = siteLow & 0xff;

  card[4] = 0x63 | 0x80; // Constant sentinel 99 with high bit set = 0xE3
  card[5] = (roomMod & 0x7f) | 0x80; // room mod 100 e.g. room 1 -> 0x81, room 5 -> 0x85
  card[6] = (floorNo & 0x7f) | 0x80; // floor div 100 e.g. floor 1 -> 0x81, floor 2 -> 0x82
  card[7] = buildingNo; // Building identifier (CardLock BldNo)
  card[8] = params.options?.openPublicDoor ? 0x01 : 0x00;
  card[9] = 0x60 | index; // 0x60 family + card index

  const [s0, s1, s2] = packDateTime(
    params.validity.startYear,
    params.validity.startMonth,
    params.validity.startDay,
    params.validity.startHour,
    params.validity.startMinute ?? 0
  );
  card[10] = s0;
  card[11] = s1;
  card[12] = s2;

  const [e0, e1, e2] = packDateTime(
    params.validity.endYear,
    params.validity.endMonth,
    params.validity.endDay,
    params.validity.endHour,
    params.validity.endMinute ?? 0
  );
  card[13] = e0;
  card[14] = e1;
  card[15] = e2;

  return card;
}

export interface EncodeSpecialCardParams extends EncodeGuestCardParams {
  passwordPin: string;
}

/**
 * Appointment's experimental 0x90 card format. Byte 0 remains the C9 record
 * marker; byte 9 carries the card family and byte 13 carries the app PIN marker.
 * The 8-bit marker is not a cryptographic or firmware-enforced password.
 */
export function encodeSpecialCard(params: EncodeSpecialCardParams): Uint8Array {
  const pin = params.passwordPin.trim();
  if (pin.length < 4) throw new Error('Le PIN de la carte spéciale doit contenir au moins 4 caractères.');
  const card = encodeGuestCard({ ...params, cardIndex: params.cardIndex ?? 9 });
  card[9] = PROUSB_CARD_TYPES.special.typeFamilyByte | ((params.cardIndex ?? 9) & 0x0f);
  let pinHash = 0;
  for (let i = 0; i < pin.length; i += 1) pinHash = (pinHash + pin.charCodeAt(i) * 31) & 0xff;
  card[13] = pinHash;
  return card;
}

export interface EncodeMasterCardParams {
  cardIndex?: number;
  validity: CardValidityWindow;
  cardType?: 'master' | 'floor' | 'building' | 'emergency';
  floorNo?: number;
  buildingNo?: number;
  siteCodeLow?: number;
  /** Byte [6] — per-card random nonce (CardLock.exe uses a random value). */
  nonce?: number;
  /**
   * Write site `0000` (wildcard). Only valid for locks that have **not** been
   * commissioned yet (fresh hard reset, site still `0000`). A commissioned
   * lock compares the full site and rejects a `0000` staff card — verified on
   * hardware: master cards must carry the installation site (`033B` here).
   */
  universal?: boolean;
}

/**
 * Encodes a proUSB Master / Floor / Building / Emergency card
 */
export function encodeMasterCard(params: EncodeMasterCardParams): Uint8Array {
  const card = new Uint8Array(16);
  const index = (params.cardIndex ?? 1) & 0x0f;
  const type = params.cardType || 'master';

  card[0] = 0xc9;
  card[1] = DEFAULT_SITE_HIGH;

  // Site handling — verified against the live CardLock.mdb and hardware:
  // a COMMISSIONED lock compares the full site, so master/emergency cards
  // must carry the installation site (e.g. 033B) by default. The wildcard
  // site 0000 is only accepted by a lock that was hard-reset and never
  // commissioned (site still 0000) — expose it solely via `universal`.
  const siteLow = (params.siteCodeLow ?? DEFAULT_SITE_LOW) & 0x3fff;
  const wildcardSite = params.universal === true;
  card[2] = wildcardSite ? 0x00 : (siteLow >> 8) & 0xff;
  card[3] = wildcardSite ? 0x00 : siteLow & 0xff;

  // Scope layout, verified against the eight genuine FloorCards still present
  // in the live `CardLock.mdb` (`CardInfo` IDs 1384-1393, issued 2026-11-04):
  //
  //   C9 12 03 3B | 7F 00 02 01 00 D6 | 1B 24 F5 | 1C 25 FB
  //                 4  5  6  7  8  9
  //
  //   [4..5] = level: 0xFF 0x00 = master / emergency (every level),
  //                    0x7F 0x00 = FloorCard (floor-level scope);
  //   [6]    = floor number (the lock compares it with its programmed FlrNo);
  //   [7]    = building number, plain BldNo — NOT `0x80 | BldNo` (0x80 there
  //            means "all buildings" on the genuine master record);
  //   [9]    = family byte | card index.
  //
  // Earlier builds wrote [4] = floor, [6] = random nonce and [7] = 0x80|Bld,
  // so a lock read the nonce as the floor: that is why FloorCards never opened.
  const buildingScope = (): number => {
    if (params.buildingNo === undefined) {
      throw new Error(
        `Carte ${type.toUpperCase()} : le numéro de bâtiment est obligatoire. Sélectionnez un bâtiment réel de la base importée.`,
      );
    }
    return assertCardLockNumber(params.buildingNo, MAX_CARDLOCK_BUILDING, 'Numéro de bâtiment');
  };

  switch (type) {
    case 'floor': {
      if (params.floorNo === undefined) {
        throw new Error(
          'Carte ÉTAGE : le numéro d’étage est obligatoire. Sélectionnez un étage réel du bâtiment choisi.',
        );
      }
      // Genuine layout (CardInfo IDs 1384-1393): level 7F 00, floor in [6],
      // building in [7]. See the block comment above.
      card[4] = 0x7f;
      card[5] = 0x00;
      card[6] = assertCardLockNumber(params.floorNo, MAX_CARDLOCK_FLOOR, 'Numéro d’étage');
      card[7] = buildingScope();
      card[9] = 0xd0 | index; // 0xD0 family for FloorCard
      break;
    }
    case 'building': {
      const buildingNo = buildingScope();
      card[4] = buildingNo;
      card[7] = 0x80 | buildingNo;
      card[9] = 0xc0 | index; // 0xC0 family for BuildingCard
      break;
    }
    case 'emergency':
      card[4] = 0xff;
      card[7] = 0x80;
      card[9] = 0xa0 | index; // 0xA0 family for EmergencyCard
      break;
    case 'master':
    default:
      card[4] = 0xff; // Master opens all
      card[7] = 0x80;
      card[9] = 0xb0 | index; // 0xB0 family for MasterCard
      break;
  }

  // Byte [5] — the only genuine staff record (`C9 12 03 3B FF 00 29 80 00 B0
  // 94 4C 5A …`) carries 0x00 while its [10..12] stamp decodes to 17:26, so
  // [5] is not derived from the validity start time: it belongs to the
  // [4..5] level field (master = FF 00, floor = 7F 00). A previous attempt to
  // derive it from the start hour was reverted; do not reintroduce that
  // without a hardware capture showing the lock needs it.
  card[5] = 0x00;
  // [6] is already the floor number on a FloorCard; the other staff families
  // carry a per-card nonce there (CardLock.exe writes a random value).
  if (type !== 'floor') {
    card[6] = params.nonce !== undefined ? params.nonce & 0xff : pseudoRand(index + 29);
  }
  card[8] = 0x00;

  const [s0, s1, s2] = packDateTime(
    params.validity.startYear,
    params.validity.startMonth,
    params.validity.startDay,
    params.validity.startHour,
    params.validity.startMinute ?? 0
  );
  card[10] = s0;
  card[11] = s1;
  card[12] = s2;

  const [e0, e1, e2] = packDateTime(
    params.validity.endYear,
    params.validity.endMonth,
    params.validity.endDay,
    params.validity.endHour,
    params.validity.endMinute ?? 59
  );
  card[13] = e0;
  card[14] = e1;
  card[15] = e2;

  return card;
}

export interface SystemCardTemplate {
  /** Bytes [2..3] — 16-bit site code, big-endian. `[0, 0]` means "universal". */
  site: [number, number];
  /** Bytes [6..8] — ResetCard parameters p5, p6, p4 (reader / model code). */
  header: [number, number, number];
  /**
   * Bytes [4..5] as found in the database.
   * @deprecated NOT written anymore: `ResetCard` derives [4..5] as the bitwise
   * complement of the site (`~site`), which is the real integrity check. Kept
   * only for traceability of the imported record.
   */
  marker?: [number, number];
  /**
   * Bytes [13..15] as found in the database.
   * @deprecated NOT written anymore: `ResetCard` fills [13..15] with `rand()`.
   * Kept only for traceability of the imported record.
   */
  tail?: [number, number, number];
}

/**
 * Template recovered from the shipped `CardLock.mdb`.
 * Only used when no database has been imported (standalone mode).
 */
export const DEFAULT_SYSTEM_CARD_TEMPLATE: SystemCardTemplate = {
  site: [0x03, 0x3b],
  marker: [0xfc, 0xc4],
  header: [0x80, 0x98, 0x00],
  tail: [0x29, 0x23, 0xbe],
};

/**
 * System / configuration card type indices (byte [9]).
 * 0x01..0x0F are the configuration family; 0x0E is the hard-reset card that
 * the original software writes (verified on hardware:
 * C9 12 03 3B FC C4 80 9C 00 0E 1A CA 58 29 23 BE).
 */
export const SYSTEM_CARD_TYPE = {
  reset: 0x01,
  hard_reset: 0x0e,
} as const;

/** Site value that makes a card acceptable by any lock (wildcard). */
export const UNIVERSAL_SITE = 0x0000;

/** True when the record is a system (configuration) card — family 0x00. */
export function isSystemCardByte(byte9: number): boolean {
  return (byte9 & 0xf0) === 0x00;
}

/**
 * Encodes a genuine proUSB system (configuration) card.
 *
 * Layout taken from the **original source**, `proRFL.dll` → exported
 * `ResetCard(char port, uint site, byte typeIndex, byte p4, byte p5, byte p6,
 * char *datetime "YYMMDDHHmm", int outHex)` (real body at `0x10001d50`):
 *
 *   [0]      0xC9
 *   [1..3]   site, big-endian 24-bit (bits 16-23 are the constant 0x12)
 *   [4..5]   bitwise complement of the 16-bit site  →  the integrity check
 *   [6]      p5      ┐
 *   [7]      p6      ├ reader / model header, read from CardLock.mdb
 *   [8]      p4      ┘
 *   [9]      typeIndex & 0x0F
 *   [10..12] date of issue (same packing as every other family)
 *   [13..15] three random bytes (rand() ×3) — pure padding
 *
 * Because [4..5] is *derived* from the site, a site of `0x0000` produces the
 * self-consistent `00 00 FF FF`, which is how a **universal** reset card is
 * built: the same wildcard convention the original software uses for master
 * cards (written with site `0000`).
 */
export function encodeSystemCard(params: {
  typeIndex: number;
  template?: SystemCardTemplate | null;
  issuedAt?: Date;
  /** 16-bit site code to write. Ignored when `universal` is true. */
  site?: number;
  /** Write site 0x0000 so the card is accepted by a lock of any system. */
  universal?: boolean;
}): Uint8Array {
  const tpl = params.template;
  const card = new Uint8Array(16);

  const templateSite = tpl ? ((tpl.site[0] << 8) | tpl.site[1]) & 0x3fff : DEFAULT_SITE_LOW & 0x3fff;
  const site = params.universal ? UNIVERSAL_SITE : (params.site ?? templateSite) & 0x3fff;

  card[0] = 0xc9;
  card[1] = DEFAULT_SITE_HIGH;
  card[2] = (site >> 8) & 0xff;
  card[3] = site & 0xff;
  // Complement of the site — verified on all six genuine system cards of
  // CardLock.mdb: 033B→FCC4, 316A→CE95, 24B6→DB49, 0000→FFFF.
  card[4] = (~card[2]) & 0xff;
  card[5] = (~card[3]) & 0xff;
  card[6] = tpl ? tpl.header[0] : 0x80;
  card[7] = tpl ? tpl.header[1] : 0x98;
  card[8] = tpl ? tpl.header[2] : 0x00;
  card[9] = params.typeIndex & 0x0f;

  const when = params.issuedAt ?? new Date();
  const [t0, t1, t2] = packDateTime(
    when.getFullYear(),
    when.getMonth() + 1,
    when.getDate(),
    when.getHours(),
    when.getMinutes(),
  );
  card[10] = t0;
  card[11] = t1;
  card[12] = t2;

  const [r0, r1, r2] = randomTail();
  card[13] = r0;
  card[14] = r1;
  card[15] = r2;

  return card;
}

export interface EncodeCommissioningCardParams {
  type:
    | 'reset' | 'hard_reset' | 'room_set' | 'time_set' | 'record' | 'checkout' | 'blacklist' | 'group_set' | 'limit'
    | 'master' | 'floor' | 'building' | 'emergency' | 'group';
  roomNumber?: string;
  floorNo?: number;
  buildingNo?: number;
  time?: { year: number; month: number; day: number; hour: number; minute: number };
  blacklistTargetHex?: string; // 8 hex digits
  cardIndex?: number;
  adminCode?: string; // Admin authentication code for hard_reset
  /** Site/marker/header/tail read from CardLock.mdb. */
  template?: SystemCardTemplate | null;
  /** Overrides the issue timestamp written at bytes [10..12]. */
  issuedAt?: Date;
  /** Write site 0x0000 so the card resets a lock of **any** system. */
  universal?: boolean;
  /** Validity window for master/floor/building/emergency cards. */
  validity?: CardValidityWindow;
}

/**
 * Encodes special setup, commissioning and audit cards.
 *
 * Staff/commissioning families (master, floor, building, emergency) delegate
 * to `encodeMasterCard` so they share the verified layout and the real
 * installation site. `group` uses the 0x80 family.
 */
export function encodeCommissioningCard(params: EncodeCommissioningCardParams): Uint8Array {
  if (params.type === 'reset' || params.type === 'hard_reset') {
    return encodeSystemCard({
      typeIndex: SYSTEM_CARD_TYPE[params.type],
      template: params.template ?? null,
      issuedAt: params.issuedAt,
      universal: params.universal,
    });
  }

  // Staff card families share the master layout and carry the installation
  // site by default (a commissioned lock rejects a 0000 site unless universal).
  if (params.type === 'master' || params.type === 'floor' || params.type === 'building' || params.type === 'emergency') {
    const tpl = params.template;
    const templateSite = tpl ? ((tpl.site[0] << 8) | tpl.site[1]) & 0x3fff : DEFAULT_SITE_LOW & 0x3fff;
    const now = params.issuedAt ?? new Date();
    const defaultValidity: CardValidityWindow = {
      startYear: now.getFullYear(),
      startMonth: now.getMonth() + 1,
      startDay: now.getDate(),
      startHour: now.getHours(),
      startMinute: now.getMinutes(),
      endYear: now.getFullYear() + 5,
      endMonth: now.getMonth() + 1,
      endDay: now.getDate(),
      endHour: 23,
      endMinute: 59,
    };
    return encodeMasterCard({
      cardIndex: params.cardIndex ?? 1,
      cardType: params.type,
      floorNo: params.floorNo,
      buildingNo: params.buildingNo,
      siteCodeLow: templateSite,
      universal: params.universal,
      validity: params.validity ?? defaultValidity,
    });
  }

  const card = new Uint8Array(16);
  const index = (params.cardIndex ?? 0) & 0x0f;

  // Site comes from the imported template (CardLock.mdb), never a hardcoded
  // value — a lock commissioned at 033B rejects cards stamped 24B6.
  const tpl = params.template;
  const siteLow = (tpl ? ((tpl.site[0] << 8) | tpl.site[1]) : DEFAULT_SITE_LOW) & 0x3fff;
  card[0] = 0xc9;
  card[1] = DEFAULT_SITE_HIGH;
  card[2] = params.universal ? 0x00 : (siteLow >> 8) & 0xff;
  card[3] = params.universal ? 0x00 : siteLow & 0xff;

  const now = params.time || {
    year: new Date().getFullYear(),
    month: new Date().getMonth() + 1,
    day: new Date().getDate(),
    hour: new Date().getHours(),
    minute: new Date().getMinutes(),
  };

  switch (params.type) {
    case 'room_set': {
      // Step 2 of lock setup: sets building & room into lock
      const clean = (params.roomNumber || '101').replace(/^[0-9]+-/, '');
      const num = parseInt(clean, 10) || 101;
      card[4] = (params.buildingNo ?? 1) & 0xff;
      card[5] = (params.floorNo ?? Math.floor(num / 100)) & 0xff;
      card[6] = (num % 100) & 0xff;
      card[7] = 0x80;
      card[8] = 0x00;
      card[9] = 0x20 | index; // 0x20 family
      card[13] = pseudoRand(index + 3);
      card[14] = pseudoRand(index + 7);
      card[15] = pseudoRand(index + 11);
      break;
    }
    case 'time_set': {
      // Step 3 of lock setup: synchronizes lock internal clock
      card[4] = pseudoRand(index + 1);
      card[5] = pseudoRand(index + 2);
      card[6] = pseudoRand(index + 3);
      card[7] = pseudoRand(index + 4);
      card[8] = 0x00;
      card[9] = 0x30 | index; // 0x30 family
      const [t0, t1, t2] = packDateTime(now.year, now.month, now.day, now.hour, now.minute);
      card[10] = t0;
      card[11] = t1;
      card[12] = t2;
      card[13] = 0x00;
      card[14] = pseudoRand(index + 5);
      card[15] = pseudoRand(index + 6);
      break;
    }
    case 'record': {
      // Audit record card: presented to lock to extract its opening log
      card[4] = pseudoRand(index + 1);
      card[5] = pseudoRand(index + 2);
      card[6] = pseudoRand(index + 3);
      card[7] = 0x00;
      card[8] = 0x00;
      card[9] = 0x10 | index; // 0x10 family
      const [t0, t1, t2] = packDateTime(now.year, now.month, now.day, now.hour, now.minute);
      card[10] = t0;
      card[11] = t1;
      card[12] = t2;
      card[13] = pseudoRand(index + 4);
      card[14] = pseudoRand(index + 5);
      card[15] = pseudoRand(index + 6);
      break;
    }
    case 'checkout': {
      // Check-out card to cancel active guest stay in lock
      const clean = (params.roomNumber || '101').replace(/^[0-9]+-/, '');
      const num = parseInt(clean, 10) || 101;
      card[4] = (num % 100) & 0xff;
      card[5] = Math.floor(num / 100) & 0xff;
      card[9] = 0x70 | index; // 0x70 family
      break;
    }
    case 'blacklist': {
      // Blacklist / revoked cards
      card[9] = 0x40 | index; // 0x40 family
      if (params.blacklistTargetHex) {
        const targetBytes = fromHex(params.blacklistTargetHex);
        for (let i = 0; i < Math.min(4, targetBytes.length); i += 1) {
          card[4 + i] = targetBytes[i];
        }
      }
      break;
    }
    case 'group_set': {
      card[9] = 0x50 | index;
      break;
    }
    case 'group': {
      // Group pass — 0x80 family, opens every room of the lock's group.
      card[4] = 0xff;
      card[5] = 0x00;
      card[6] = pseudoRand(index + 41);
      card[7] = 0x80;
      card[8] = 0x00;
      card[9] = 0x80 | index; // 0x80 family
      card[13] = pseudoRand(index + 13);
      card[14] = pseudoRand(index + 17);
      card[15] = pseudoRand(index + 19);
      break;
    }
    case 'limit': {
      card[9] = 0x40 | index;
      break;
    }
  }

  return card;
}

/**
 * Resolves the card family from byte [9].
 *
 * Families 0x10..0xD0 use the high nibble as the family marker. Family 0x00
 * (system / configuration cards) uses the **low** nibble as the type index:
 * 0x01 = reset, 0x0E = hard reset. There is no 0x00 "family" collision, so the
 * old first-match loop wrongly reported every reset card as a hard reset.
 */
function resolveCardType(byte9: number): ProUsbCardType {
  const family = byte9 & 0xf0;
  if (family === 0x00) {
    return (byte9 & 0x0f) === SYSTEM_CARD_TYPE.hard_reset ? 'hard_reset' : 'reset';
  }
  for (const [type, meta] of Object.entries(PROUSB_CARD_TYPES)) {
    if (meta.typeFamilyByte === family) return type as ProUsbCardType;
  }
  return 'guest';
}

/**
 * Decodes any raw 16-byte proUSB card record into structured details.
 *
 * The field layout is taken from the original `proRFL.dll` builders, not from
 * guesswork:
 *   ResetCard   → [4..5] = ~site, [13..15] = random padding
 *   GuestCard   → [4] sentinel, [5] room, [6] floor, [7] building, [13..15] end
 *   MasterCard  → [4] level, [5] level low byte, [6] nonce, [7] 0x80 | building, [13..15] end
 *
 * Consequences for reading:
 *   • a system card has **no expiry date** — [13..15] is random, so it is
 *     never decoded as a date;
 *   • invalid date fields return `null` (reported as "unknown") instead of a
 *     fabricated 1st January or a 1899 placeholder;
 *   • the site-complement integrity check of system cards is exposed through
 *     `siteComplementOk`, and `isUniversalSite` flags a wildcard `0000` card.
 */
export function decodeCardRecord(rawBytesOrHex: Uint8Array | string): DecodedProUsbCard {
  const input = typeof rawBytesOrHex === 'string' ? fromHex(rawBytesOrHex) : rawBytesOrHex;
  if (input.length === 0) {
    throw new Error('Empty record: nothing to decode');
  }

  // Une lecture ne perd jamais de donnée : une trame courte est complétée et
  // signalée, jamais rejetée.
  const bytesReceived = input.length;
  const bytes = new Uint8Array(16);
  bytes.set(input.slice(0, 16));

  const notes: string[] = [];
  const isProUsbFormat = bytes[0] === 0xc9 && bytes[1] === 0x12;

  if (bytesReceived < 16) {
    notes.push(`Trame incomplète : ${bytesReceived} octet(s) reçu(s), complétée à 16 pour l'affichage.`);
  }
  if (!isProUsbFormat) {
    notes.push(
      "Format non proUSB : l'en-tête C9 12 est absent. Carte d'un autre système — octets bruts conservés, aucun champ interprété.",
    );
  }

  const rawHex = toHex(bytes);
  const rawTypeIndex = bytes[9];
  const cardIndex = rawTypeIndex & 0x0f;
  const type = resolveCardType(rawTypeIndex);
  const isSystem = isSystemCardByte(rawTypeIndex);

  // Site code is stored big-endian: [2]=high, [3]=low (C9 12 24 B6 ...)
  const siteLow = ((bytes[2] << 8) | bytes[3]) & 0x3fff;
  const siteCode = `${toHex([bytes[0], bytes[1]])}-${siteLow.toString(16).padStart(4, '0').toUpperCase()}`;

  const decoded: DecodedProUsbCard = {
    rawHex,
    type,
    cardIndex,
    rawTypeIndex,
    isProUsbFormat,
    bytes: Array.from(bytes),
    bytesReceived,
    marker: [bytes[4], bytes[5]],
    header: [bytes[6], bytes[7], bytes[8]],
    tail: [bytes[13], bytes[14], bytes[15]],
    siteCode,
    siteValue: siteLow,
    isUniversalSite: siteLow === UNIVERSAL_SITE,
    notes,
    options: {
      allowDeadbolt: false,
      coverCardsBefore: type === 'hard_reset',
      openPublicDoor: false,
    },
  };

  // Carte d'un autre système : on ne devine rien, on rend les octets bruts.
  if (!isProUsbFormat) {
    return decoded;
  }

  if (isSystem) {
    // [4..5] must be the bitwise complement of [2..3]: that is the integrity
    // check ResetCard creates and the reader verifies.
    decoded.siteComplementOk = bytes[4] === ((~bytes[2]) & 0xff) && bytes[5] === ((~bytes[3]) & 0xff);
    if (!decoded.siteComplementOk) {
      notes.push('Complément de site incohérent : [4..5] ≠ ~[2..3] (carte altérée ou écrite par un autre outil).');
    }

    // [10..12] = date of issue. [13..15] = random padding, never a date.
    const issued = unpackStamp(bytes[10], bytes[11], bytes[12], {
      refYear: new Date().getFullYear(),
    });
    if (issued) {
      decoded.validity = stampToValidity(issued, null);
      decoded.endIsUnknown = true;
      decoded.issuedAt = formatIso(issued);
    } else {
      notes.push("Date d'émission illisible (octets [10..12]) : aucune date n'est affichée.");
    }
  } else if (type === 'guest' || type === 'special') {
    // Guest and custom 0x90 Special cards share the room/floor bytes.
    const roomMod = bytes[5] & 0x7f;
    const floor = bytes[6] & 0x7f;
    decoded.buildingNo = bytes[7] & 0x0f;
    decoded.floorNo = floor;
    decoded.roomMod100 = roomMod;
    decoded.roomDiv100 = floor;
    decoded.roomNumber = `${floor * 100 + roomMod}`;
    decoded.options.openPublicDoor = bytes[8] === 0x01;

    const start = unpackStamp(bytes[10], bytes[11], bytes[12], {
      refYear: new Date().getFullYear(),
    });
    if (type === 'special') {
      // Appointment's 0x90 variant reserves byte [13] for its PIN marker,
      // so it must never be interpreted as the end-of-stay timestamp.
      decoded.specialPinHash = bytes[13];
      decoded.endIsUnknown = true;
      if (start) decoded.issuedAt = formatIso(start);
      else notes.push('Date de création illisible (octets [10..12]).');
      notes.push('Carte spéciale 0x90 : le marqueur PIN sur un octet n’est pas une protection cryptographique certifiée par le firmware.');
    } else {
      const end = start
        ? unpackStamp(bytes[13], bytes[14], bytes[15], {
            refYear: start.year,
            notBeforeYear: start.year,
          })
        : null;
      if (start) decoded.validity = stampToValidity(start, end);
      if (!start) notes.push('Début de validité illisible (octets [10..12]) : aucune date affichée.');
      else if (!end) notes.push('Fin de validité illisible (octets [13..15]) : seule la date de début est affichée.');
    }
  } else if (type === 'master' || type === 'floor' || type === 'building' || type === 'emergency') {
    // [7] low nibble = the building the staff card is bound to (0 = all).
    const scopedBuilding = bytes[7] & 0x0f;
    if (type === 'floor') {
      // Genuine FloorCards (CardInfo IDs 1384-1393) carry 7F 00 in [4..5],
      // the floor number in [6] and the plain building number in [7].
      decoded.floorNo = bytes[6];
      decoded.buildingNo = scopedBuilding;
      if (bytes[4] !== 0x7f) {
        notes.push(
          `En-tête de carte Étage inattendu en [4] : 0x${bytes[4].toString(16).padStart(2, '0')} (attendu 0x7F sur les cartes d’origine).`,
        );
      }
      if (bytes[6] > MAX_CARDLOCK_FLOOR) {
        notes.push(`Numéro d’étage hors plage en [6] : ${bytes[6]} (attendu 0 à ${MAX_CARDLOCK_FLOOR}).`);
      }
    }
    if (type === 'building') {
      decoded.buildingNo = bytes[4];
      if (scopedBuilding !== 0 && scopedBuilding !== bytes[4]) {
        notes.push(`Incohérence de bâtiment : [4] = ${bytes[4]} mais [7] = ${scopedBuilding}.`);
      }
    }
    if ((type === 'master' || type === 'emergency') && scopedBuilding !== 0) {
      decoded.buildingNo = scopedBuilding;
    }

    const start = unpackStamp(bytes[10], bytes[11], bytes[12], {
      refYear: new Date().getFullYear(),
    });
    const end = start
      ? unpackStamp(bytes[13], bytes[14], bytes[15], {
          refYear: start.year,
          notBeforeYear: start.year,
        })
      : null;
    if (start) decoded.validity = stampToValidity(start, end);
    if (!start) notes.push('Début de validité illisible (octets [10..12]) : aucune date affichée.');
    else if (!end) notes.push('Fin de validité illisible (octets [13..15]) : seule la date de début est affichée.');
  } else if (type === 'room_set') {
    decoded.buildingNo = bytes[4];
    decoded.floorNo = bytes[5];
    decoded.roomMod100 = bytes[6];
    decoded.roomNumber = `${bytes[5] * 100 + bytes[6]}`;
  }

  return decoded;
}

function formatIso(stamp: DecodedStamp): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${stamp.year}-${p(stamp.month)}-${p(stamp.day)}T${p(stamp.hour)}:${p(stamp.minute)}`;
}
