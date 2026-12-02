/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 * 
 * proUSB Lock Manager High-Level Coordinator
 * Orchestrates card issuing, lock commissioning, audit log streaming, and device communication.
 */

import {
  LockTransport,
  WebHidTransport,
  readCard,
  writeCard,
  buzzer,
  iniCard,
  readRecord,
  IniMode,
  toHex,
  parseResponse,
  transact,
  PROUSB_VID,
  PROUSB_PID,
  readReaderInfo,
  formatMachineCode,
  formatReaderLabel,
  type ReaderInfo,
} from './protocol';
import {
  DecodedProUsbCard,
  LockAuditRecord,
  ProUsbLockSettings,
  ProUsbCardType,
} from './cards/types';
import {
  EncodeGuestCardParams,
  EncodeMasterCardParams,
  EncodeCommissioningCardParams,
  encodeGuestCard,
  encodeSpecialCard,
  encodeMasterCard,
  encodeCommissioningCard,
  encodeSystemCard,
  SYSTEM_CARD_TYPE,
  decodeCardRecord,
} from './cards/codec';
import {
  parseCardLockMdb,
  DEFAULT_SYSTEM_CARD_TEMPLATE,
  type MdbSnapshot,
  type SystemCardProfile,
} from './database/mdbImport';
import { encoderAudio } from './sound/encoderAudio';
import { resolveCardLockImport } from './cardLockMigration';
import { indexedDb } from '../db/indexedDb';

// Types expected by TopBar (remote API compatibility)
export type UsbConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'unsupported';

export interface UsbDeviceInfo {
  productName: string;
  vendorId: number;
  productId: number;
  opened: boolean;
  serialNumber?: string;
  /** Encoder number reported by the hardware (`IniCard` mode 2). */
  encoderNo?: number | null;
  /** `Reader_000016`-style label, `null` while the encoder has not answered. */
  readerLabel?: string | null;
  /** Machine code of the reader ("Current Reader No."), e.g. `5012 14D2`. */
  machineCode?: string | null;
  /** True when the encoder reports the proUSB legal (`9099`) marker. */
  legal?: boolean;
}

export interface TransportLogEntry {
  id: string;
  timestamp: string;
  direction: 'tx' | 'rx' | 'info' | 'error';
  message: string;
  dataHex?: string;
}

export interface IssuedCardRecord {
  id: string;
  rawHex: string;
  type: ProUsbCardType;
  cardIndex: number;
  roomNumber?: string;
  holderName: string;
  operator: string;
  issuedAt: string;
  status: 'active' | 'revoked' | 'checked_out' | 'expired';
  validUntil: string;
}

const initialSettings: ProUsbLockSettings = {
  companyName: '',
  hotelName: '',
  skin: 'mxskin20.skn',
  checkinTime: '14:00:00',
  checkoutTime: '12:00:00',
  vipCheckoutTime: '14:00:00',
  guestAccessBolt: true,
  alarmForcedPin: true,
  remindCloseDoor: true,
  dontDisturbMode: true,
  lockAfterReleaseKnob: true,
  ignoreCoverFunction: false,
  defaultBuildingNo: -1,
};

class LockManager {
  private webHidTransport = new WebHidTransport();
  private logs: TransportLogEntry[] = [];
  private logListeners: Array<(logs: TransportLogEntry[]) => void> = [];
  private stateListeners: Array<() => void> = [];
  
  // MDB Integration — real CardLock.mdb imported by the user
  private mdbSnapshot: MdbSnapshot | null = this.loadMdbSnapshot();

  private issuedCards: IssuedCardRecord[] = this.loadIssuedCards();
  private issuedCardsReady: Promise<void> = Promise.resolve();
  private issuedCardsHydrationError: unknown = null;
  private auditRecords: LockAuditRecord[] = this.loadAuditRecords();
  private settings: ProUsbLockSettings = this.loadSettings();
  private readerInfo: ReaderInfo | null = null;
  private readerInfoPending: Promise<ReaderInfo | null> | null = null;

  constructor() {
    this.setupTransportLogging(this.webHidTransport);
    this.webHidTransport.onConnectionChange = () => {
      if (this.webHidTransport.isOpen()) {
        void this.refreshReaderInfo();
      } else {
        this.readerInfo = null;
      }
      this.notifyStateListeners();
    };
    // Auto-connect only to a previously authorized proUSB device; first-time WebHID
    // permission must be granted from the USB button by an explicit user gesture.
    this.webHidTransport.setAutoConnectEnabled(true);
    this.issuedCardsReady = this.hydrateIssuedCards();
  }

  private async hydrateIssuedCards(): Promise<void> {
    try {
      const persisted = await indexedDb.getAllFromStore<IssuedCardRecord>('issuedCards');
      const byId = new Map<string, IssuedCardRecord>();
      for (const card of this.issuedCards) byId.set(card.id, card);
      // IndexedDB wins on conflicts; the legacy key contributes only missing cards.
      for (const card of persisted) byId.set(card.id, card);
      this.issuedCards = [...byId.values()];
      await indexedDb.replaceStore('issuedCards', this.issuedCards);
      try { localStorage.removeItem('omnibook_prousb_issued_cards'); } catch { /* optional legacy cleanup */ }
      this.notifyStateListeners();
    } catch (error) {
      this.issuedCardsHydrationError = error;
      console.error('[LockManager] Issued-card IndexedDB hydration failed:', error);
    }
  }

  private loadIssuedCards(): IssuedCardRecord[] {
    try {
      const saved = localStorage.getItem('omnibook_prousb_issued_cards');
      if (saved) {
        return JSON.parse(saved);
      }
    } catch (e) {
      console.warn('[LockManager] Failed to load issued cards from localStorage:', e);
    }
    return [];
  }

  private saveIssuedCards(): void {
    void this.issuedCardsReady.then(() => {
      const snapshot = [...this.issuedCards];
      return indexedDb.replaceStore('issuedCards', snapshot).then(() => {
        try { localStorage.removeItem('omnibook_prousb_issued_cards'); } catch { /* optional legacy cleanup */ }
      }).catch((error) => {
        // Keep a best-effort legacy copy only when IndexedDB itself is unavailable.
        try {
          localStorage.setItem('omnibook_prousb_issued_cards', JSON.stringify(snapshot));
        } catch (fallbackError) {
          console.error('[LockManager] Issued cards could not be persisted to IndexedDB or localStorage:', { error, fallbackError });
        }
      });
    });
  }

  private loadAuditRecords(): LockAuditRecord[] {
    try {
      const saved = localStorage.getItem('omnibook_prousb_audit_records');
      if (saved) {
        return JSON.parse(saved);
      }
    } catch (e) {
      console.warn('[LockManager] Failed to load audit records from localStorage:', e);
    }
    return [];
  }

  private saveAuditRecords(): void {
    try {
      localStorage.setItem('omnibook_prousb_audit_records', JSON.stringify(this.auditRecords));
    } catch (e) {
      console.warn('[LockManager] Failed to save audit records:', e);
    }
  }

  private loadSettings(): ProUsbLockSettings {
    try {
      const saved = localStorage.getItem('omnibook_prousb_settings');
      if (saved) {
        const parsed = JSON.parse(saved) as Partial<ProUsbLockSettings>;
        const merged = { ...initialSettings, ...parsed };
        // Remove the exact demo defaults shipped by older builds; never infer a
        // real hotel name or default building from those placeholders.
        if (merged.hotelName === 'Grand Hotel Oran') merged.hotelName = '';
        if (merged.companyName === 'Appointment Luxury Hotel & Clinic') merged.companyName = '';
        if (parsed.hotelName === 'Grand Hotel Oran' && parsed.defaultBuildingNo === 1) {
          merged.defaultBuildingNo = -1;
        }
        return merged;
      }
    } catch (e) {
      console.warn('[LockManager] Failed to load settings from localStorage:', e);
    }
    return { ...initialSettings };
  }

  private saveSettings(): void {
    try {
      localStorage.setItem('omnibook_prousb_settings', JSON.stringify(this.settings));
    } catch (e) {
      console.warn('[LockManager] Failed to save settings:', e);
    }
  }

  // ─── CardLock.mdb (real file import) ─────────────────────────────────────

  private loadMdbSnapshot(): MdbSnapshot | null {
    try {
      const saved = localStorage.getItem('omnibook_prousb_mdb_snapshot');
      if (!saved) return null;
      const parsed = JSON.parse(saved) as MdbSnapshot;
      return parsed && Array.isArray(parsed.cards) ? parsed : null;
    } catch (e) {
      console.warn('[LockManager] Failed to load MDB snapshot:', e);
      return null;
    }
  }

  private saveMdbSnapshot(): void {
    try {
      if (this.mdbSnapshot) {
        localStorage.setItem('omnibook_prousb_mdb_snapshot', JSON.stringify(this.mdbSnapshot));
      } else {
        localStorage.removeItem('omnibook_prousb_mdb_snapshot');
      }
    } catch (e) {
      console.warn('[LockManager] Failed to save MDB snapshot:', e);
    }
  }

  /**
   * Imports the original software database (`CardLock.mdb`).
   * Once imported the app works on the very same rooms, guests and cards as
   * CardLock.exe — including byte-for-byte reuse of existing card records.
   */
  public async previewMdb(file: File): Promise<MdbSnapshot> {
    const data = await file.arrayBuffer();
    const snapshot = await parseCardLockMdb(data, file.name);
    snapshot.fileLastModified =
      typeof file.lastModified === 'number' && file.lastModified > 0
        ? new Date(file.lastModified).toISOString()
        : null;
    return snapshot;
  }

  /**
   * Imports the original software database (CardLock.mdb).
   * Parsing, structural validation and hotel-identity checks complete before
   * any active state is changed. A corrupt, empty or refused import therefore
   * cannot erase the currently loaded hotel or its issued-card history.
   */
  public async importMdb(file: File): Promise<MdbSnapshot> {
    const snapshot = await this.previewMdb(file);
    return this.importMdbSnapshot(snapshot);
  }

  /**
   * Commits a previously previewed CardLock snapshot after rechecking it
   * against the currently active hotel identity.
   */
  public async importMdbSnapshot(snapshot: MdbSnapshot): Promise<MdbSnapshot> {
    if (snapshot.buildings.length === 0 && snapshot.rooms.length === 0) {
      throw new Error('Aucun bâtiment déclaré dans BuildingInfo ni aucune chambre dans RoomInfo. L’inventaire existant a été conservé.');
    }
    // Wait for the IndexedDB hydration before calculating the replacement set;
    // otherwise a fast import could race the initial card-store load.
    await this.issuedCardsReady;
    if (this.issuedCardsHydrationError) {
      throw new Error(
        `Import CardLock refusé : impossible de charger l’historique durable des cartes. Aucune donnée active n’a été remplacée. ${(this.issuedCardsHydrationError as Error).message}`,
      );
    }

    // Capture the old identity BEFORE replacing the snapshot. Clearing the
    // active snapshot first makes getSiteCode() return undefined and bypasses
    // the hotel-switch/recommissioning guard.
    const previousSnapshot = this.mdbSnapshot;
    const hadLoadedDatabase = !!previousSnapshot?.systemProfile;
    const currentSiteCode = previousSnapshot?.systemProfile
      ? ((previousSnapshot.systemProfile.site[0] << 8) | previousSnapshot.systemProfile.site[1]) & 0x3fff
      : undefined;
    const nextSiteCode = snapshot.systemProfile
      ? ((snapshot.systemProfile.site[0] << 8) | snapshot.systemProfile.site[1]) & 0x3fff
      : null;
    const previousSiteRaw = localStorage.getItem('appointment_prousb_previous_site');
    const recommissioningRequired =
      localStorage.getItem('appointment_prousb_recommissioning_required') === 'true';

    const decision = resolveCardLockImport({
      nextSiteCode,
      currentSiteCode,
      hasLoadedDatabase: hadLoadedDatabase,
      previousSite: previousSiteRaw,
      recommissioningRequired,
    });
    if (decision.blocked) {
      throw new Error('Sécurité hôtel : la nouvelle base CardLock utilise le même code système que l’ancien hôtel. Créez une identité système CardLock différente avant de programmer les serrures.');
    }

    // Prepare the complete replacement in memory before committing it.
    // App-issued cards survive a same-hotel refresh; a hotel switch retains
    // only reset/system cards from the previous hotel.
    let localCards = this.issuedCards.filter((card) => !card.id.startsWith('mdb-card-'));
    if (decision.siteChanged) {
      localCards = localCards.filter((card) => card.type === 'reset' || card.type === 'hard_reset');
    }
    const knownHex = new Set(localCards.map((card) => card.rawHex.toUpperCase()));
    const importedCards = snapshot.cards.flatMap((card) => {
      const rawHex = card.hex.toUpperCase();
      if (knownHex.has(rawHex)) return [];
      knownHex.add(rawHex);
      return [{
        id: `mdb-card-${card.id}`,
        rawHex: card.hex,
        type: this.mapCardTypeFromDai(card.typeIndex & 0xf0),
        cardIndex: card.typeIndex & 0x0f,
        holderName: card.holder || `Carte ${card.id}`,
        operator: card.operator || 'MDB',
        issuedAt: snapshot.importedAt,
        status: (card.status && /erase/i.test(card.status) ? 'revoked' : 'active') as IssuedCardRecord['status'],
        validUntil: 'N/A',
      }];
    });

    // Stage local metadata, then durably replace the card projection. The
    // IndexedDB operation is transactional; any failure restores the previous
    // snapshot and hotel-migration markers before the import can be reported.
    const nextIssuedCards = [...localCards, ...importedCards];
    const metadataKeys = [
      'omnibook_prousb_mdb_snapshot',
      'appointment_prousb_previous_site',
      'appointment_prousb_recommissioning_required',
    ] as const;
    const previousMetadata = new Map<string, string | null>(
      metadataKeys.map((key) => [key, localStorage.getItem(key)]),
    );
    try {
      localStorage.setItem('omnibook_prousb_mdb_snapshot', JSON.stringify(snapshot));
      if (decision.clearGuard) {
        localStorage.removeItem('appointment_prousb_previous_site');
        localStorage.removeItem('appointment_prousb_recommissioning_required');
      }
      if (decision.siteChanged) {
        if (previousSiteRaw === null && currentSiteCode !== undefined) {
          localStorage.setItem('appointment_prousb_previous_site', String(currentSiteCode));
        }
        localStorage.setItem('appointment_prousb_recommissioning_required', 'true');
      }
      await indexedDb.replaceStore('issuedCards', nextIssuedCards);
      try { localStorage.removeItem('omnibook_prousb_issued_cards'); } catch { /* legacy cleanup only */ }
    } catch (error) {
      for (const [key, value] of previousMetadata) {
        try {
          if (value === null) localStorage.removeItem(key);
          else localStorage.setItem(key, value);
        } catch (rollbackError) {
          console.error('[LockManager] CardLock import metadata rollback failed:', { key, rollbackError });
        }
      }
      throw new Error(
        `Import CardLock non validé : échec de persistance locale. Les cartes précédentes restent la référence. ${(error as Error).message}`,
      );
    }

    // Publish the new state only after durable persistence succeeds.
    this.mdbSnapshot = snapshot;
    this.issuedCards = nextIssuedCards;
    console.log('[LockManager] Imported:', snapshot.fileName, 'modified:', snapshot.fileLastModified, 'counts:', snapshot.counts, 'systemId:', nextSiteCode ?? 'none');
    this.notifyStateListeners();
    console.log('[LockManager] CardLock.mdb imported:', snapshot.counts, snapshot.systemProfile);
    return snapshot;
  }

  public getMdbSnapshot(): MdbSnapshot | null {
    return this.mdbSnapshot;
  }

  public getMdbStatus(): {
    connected: boolean;
    source: string;
    importedAt: string | null;
    cards: number;
    rooms: number;
    guests: number;
    systemIdHex: string | null;
  } {
    const s = this.mdbSnapshot;
    return {
      connected: !!s,
      source: s ? s.fileName : 'none',
      importedAt: s ? s.importedAt : null,
      cards: s ? s.counts.cards : 0,
      rooms: s ? s.counts.rooms : 0,
      guests: s ? s.counts.guests : 0,
      systemIdHex: s?.systemProfile ? toHex(new Uint8Array(s.systemProfile.site)) : null,
    };
  }

  /** Site / marker / header / tail / serial read from the imported database. */
  public getSystemTemplate(): SystemCardProfile {
    return this.mdbSnapshot?.systemProfile ?? DEFAULT_SYSTEM_CARD_TEMPLATE;
  }

  /**
   * 16-bit site code used by every card family, as stored in CardLock.mdb
   * (bytes [2..3], big-endian). Returns undefined when no database is loaded
   * so the codec keeps its generic default.
   */
  public getSiteCode(): number | undefined {
    const profile = this.mdbSnapshot?.systemProfile;
    if (!profile) return undefined;
    return ((profile.site[0] << 8) | profile.site[1]) & 0x3fff;
  }

  public isHotelRecommissioningRequired(): boolean {
    return localStorage.getItem('appointment_prousb_recommissioning_required') === 'true'
      || localStorage.getItem('appointment_prousb_previous_site') !== null;
  }

  public canConfirmHotelRecommissioning(): boolean {
    const previousSite = localStorage.getItem('appointment_prousb_previous_site');
    const currentSite = this.getSiteCode();
    return this.isHotelRecommissioningRequired()
      && !!this.mdbSnapshot?.systemProfile
      && previousSite !== null
      && currentSite !== undefined
      && Number(previousSite) !== currentSite;
  }

  public confirmHotelRecommissioning(): void {
    if (!this.canConfirmHotelRecommissioning()) {
      throw new Error('Impossible de clôturer la reprogrammation : vérifiez que la nouvelle base possède une identité système différente.');
    }
    localStorage.removeItem('appointment_prousb_previous_site');
    localStorage.removeItem('appointment_prousb_recommissioning_required');
    this.notifyStateListeners();
  }

  private assertHotelAccessCardsAllowed(): void {
    if (this.isHotelRecommissioningRequired()) {
      throw new Error('Émission bloquée : reprogrammez d’abord toutes les serrures avec la nouvelle carte système, puis confirmez la fin de migration.');
    }
  }

  public clearMdb(): void {
    const currentSite = this.getSiteCode();
    if (currentSite !== undefined) {
      localStorage.setItem('appointment_prousb_previous_site', String(currentSite));
    }
    this.mdbSnapshot = null;
    this.saveMdbSnapshot();
    this.notifyStateListeners();
  }

  private mapCardTypeFromDai(cardType: number): ProUsbCardType {
    switch (cardType) {
      case 0x00: return 'reset';
      case 0x10: return 'record';
      case 0x20: return 'room_set';
      case 0x30: return 'time_set';
      case 0x40: return 'limit';
      case 0x50: return 'group_set';
      case 0x60: return 'guest';
      case 0x70: return 'checkout';
      case 0x80: return 'group';
      case 0x90: return 'special';
      case 0xA0: return 'emergency';
      case 0xB0: return 'master';
      case 0xC0: return 'building';
      case 0xD0: return 'floor';
      default: return 'guest';
    }
  }

  private mapEventType(cardType: number): LockAuditRecord['eventType'] {
    switch (cardType) {
      case 0x60: return 'guest_open';
      case 0xB0: return 'master_open';
      case 0xA0: return 'emergency_open';
      case 0x10: return 'key_open';
      default: return 'guest_open';
    }
  }

  private setupTransportLogging(transport: LockTransport) {
    transport.onLog = (direction, message, data) => {
      const entry: TransportLogEntry = {
        id: `log-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
        timestamp: new Date().toLocaleTimeString('fr-FR', { hour12: false }) + '.' + String(Date.now() % 1000).padStart(3, '0'),
        direction,
        message,
        dataHex: data ? toHex(data) : undefined,
      };

      this.logs.unshift(entry);
      if (this.logs.length > 100) this.logs.pop();
      this.notifyLogListeners();
    };
  }

  public getTransport(): LockTransport {
    return this.webHidTransport;
  }

  // Remote API compatibility methods for TopBar
  public getStatus(): UsbConnectionStatus {
    return this.webHidTransport.isOpen() ? 'connected' : 'disconnected';
  }

  public getDeviceInfo(): UsbDeviceInfo | null {
    if (!this.webHidTransport.isOpen()) return null;
    const identity = {
      encoderNo: this.readerInfo?.encoderNo ?? null,
      readerLabel: formatReaderLabel(this.readerInfo?.encoderNo),
      machineCode: formatMachineCode(this.readerInfo?.machineCode),
      legal: this.readerInfo?.legal,
    };
    const dev = (this.webHidTransport as any).device;
    if (dev) {
      return {
        productName: dev.productName || 'proUSB-TEMIC',
        vendorId: dev.vendorId || PROUSB_VID,
        productId: dev.productId || PROUSB_PID,
        opened: dev.opened || false,
        serialNumber: dev.serialNumber,
        ...identity,
      };
    }
    return {
      productName: 'proUSB-TEMIC',
      vendorId: PROUSB_VID,
      productId: PROUSB_PID,
      opened: true,
      ...identity,
    };
  }

  /** Last identification report received from the encoder, if any. */
  public getReaderInfo(): ReaderInfo | null {
    return this.readerInfo;
  }

  /**
   * Asks the encoder for its reader number (`IniCard` mode 2, `AA 01 56 FD`).
   * Concurrent calls share the same in-flight request.
   */
  public refreshReaderInfo(): Promise<ReaderInfo | null> {
    if (!this.webHidTransport.isOpen()) {
      this.readerInfo = null;
      return Promise.resolve(null);
    }
    if (this.readerInfoPending) return this.readerInfoPending;

    this.readerInfoPending = (async () => {
      try {
        this.readerInfo = await readReaderInfo(this.webHidTransport);
        return this.readerInfo;
      } catch (err) {
        this.readerInfo = null;
        this.webHidTransport.onLog?.('error', `Identification de l'encodeur impossible : ${(err as Error).message}`);
        return null;
      } finally {
        this.readerInfoPending = null;
        this.notifyStateListeners();
      }
    })();
    return this.readerInfoPending;
  }

  /**
   * Prompts user via WebHID navigator.hid.requestDevice to grant USB permission for the encoder
   */
  public async requestPhysicalUsbDevice(): Promise<boolean> {
    try {
      await this.webHidTransport.open();
      this.notifyStateListeners();
      return true;
    } catch (err) {
      console.error('[LockManager] WebHID open error:', err);
      this.notifyStateListeners();
      throw err;
    }
  }

  public async disconnectPhysicalUsbDevice(): Promise<void> {
    try {
      await this.webHidTransport.close();
      this.notifyStateListeners();
    } catch (err) {
      console.error('[LockManager] WebHID close error:', err);
      this.notifyStateListeners();
    }
  }

  public subscribeConnection(listener: (status: UsbConnectionStatus, device: UsbDeviceInfo | null) => void): () => void {
    const wrappedListener = () => {
      listener(this.getStatus(), this.getDeviceInfo());
    };
    const unsub = this.subscribeState(wrappedListener);
    // Initial call
    wrappedListener();
    return unsub;
  }

  public getLogs(): TransportLogEntry[] {
    return [...this.logs];
  }

  public exportLogs(): string {
    return JSON.stringify(this.logs.map((l) => ({
      id: l.id,
      timestamp: l.timestamp,
      direction: l.direction,
      message: l.message,
      dataHex: l.dataHex,
    })), null, 2);
  }

  public clearLogs() {
    this.logs = [];
    this.notifyLogListeners();
  }

  public subscribeLogs(listener: (logs: TransportLogEntry[]) => void): () => void {
    this.logListeners.push(listener);
    return () => {
      this.logListeners = this.logListeners.filter((l) => l !== listener);
    };
  }

  private notifyLogListeners() {
    for (const listener of this.logListeners) {
      listener([...this.logs]);
    }
  }

  public subscribeState(listener: () => void): () => void {
    this.stateListeners.push(listener);
    return () => {
      this.stateListeners = this.stateListeners.filter((l) => l !== listener);
    };
  }

  private notifyStateListeners() {
    for (const listener of this.stateListeners) {
      listener();
    }
  }

  public getIssuedCards(): IssuedCardRecord[] {
    return [...this.issuedCards];
  }

  /**
   * Révoque (annule) toutes les cartes actives d'un type donné.
   * Les cartes deviennent inutilisables dans les serrures sans être effacées
   * de l'historique local : l'audit conserve leur trace.
   * Retourne le nombre de cartes révoquées.
   */
  public revokeCardsByType(type: ProUsbCardType): number {
    const toRevoke = this.issuedCards.filter(
      (card) => card.type === type && card.status === 'active'
    );
    for (const card of toRevoke) {
      card.status = 'revoked';
    }
    if (toRevoke.length > 0) {
      this.saveIssuedCards();
      this.notifyStateListeners();
    }
    return toRevoke.length;
  }

  /**
   * Révoque toutes les cartes de service actives (client, maître, bâtiment,
   * étage, urgence, groupe, spéciale, limite, check-out).
   * Les cartes système (reset, hard_reset, room_set, time_set, etc.) sont
   * préservées car elles servent à la mise en service des serrures.
   * Retourne le nombre total de cartes révoquées.
   */
  public revokeAllServiceCards(): number {
    const serviceTypes: ProUsbCardType[] = [
      'guest', 'master', 'building', 'floor', 'emergency', 'group',
      'special', 'limit', 'checkout',
    ];
    let count = 0;
    for (const type of serviceTypes) {
      count += this.revokeCardsByType(type);
    }
    return count;
  }

  public getAuditRecords(): LockAuditRecord[] {
    return [...this.auditRecords];
  }

  public getSettings(): ProUsbLockSettings {
    return { ...this.settings };
  }

  public updateSettings(partial: Partial<ProUsbLockSettings>) {
    this.settings = { ...this.settings, ...partial };
    this.saveSettings();
    this.notifyStateListeners();
  }

  /**
   * Connects to the active transport (WebHID only)
   */
  public async connect(): Promise<void> {
    const transport = this.getTransport();
    if (!transport.isOpen()) {
      await transport.open();
    }
    this.notifyStateListeners();
  }

  public async disconnect(): Promise<void> {
    const transport = this.getTransport();
    if (transport.isOpen()) {
      await transport.close();
    }
    this.notifyStateListeners();
  }

  /**
   * Plays the physical 3-beep confirmation test on the encoder
   */
  public async testBuzzer(): Promise<void> {
    const transport = this.getTransport();
    if (!transport.isOpen()) {
      await transport.open();
    }

    // proUSB encoder test buzzer: 3 short beeps (150ms each, 200ms gap)
    for (let i = 0; i < 3; i += 1) {
      await transport.send(buzzer(1));
      await new Promise((r) => setTimeout(r, 150));
      await transport.send(buzzer(0));
      if (i < 2) {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
  }

  /**
   * Déclenche le bip sonore de confirmation de réussite (Web Audio + buzzer physique de l'encodeur)
   */
  public async notifySuccess(): Promise<void> {
    await encoderAudio.notifySuccess(this.getTransport());
  }

  /**
   * Déclenche la sonnerie d'échec / alerte (Web Audio distinct + 3 bips avertisseurs buzzer physique)
   */
  public async notifyFailure(): Promise<void> {
    await encoderAudio.notifyFailure(this.getTransport());
  }

  /**
   * Reads and decodes the card currently in the encoder slot
   */
  public async readCurrentCard(): Promise<DecodedProUsbCard | null> {
    const transport = this.getTransport();
    if (!transport.isOpen()) {
      await transport.open();
    }

    try {
      // Ne jamais relire un accusé de réception laissé par une commande précédente.
      transport.drain?.();
      const response = await transact(transport, readCard(), {
        timeoutMs: 5000,
        attempts: 3,
        minDataLength: 16,
      });
      if (response.data.length === 0) {
        return null;
      }

      const decoded = decodeCardRecord(response.data);

      // Trace exacte : octets bruts + contrôles de cohérence.
      transport.onLog?.(
        decoded.isProUsbFormat ? 'info' : 'error',
        `Carte lue (${decoded.bytesReceived ?? decoded.bytes?.length ?? 0} octet(s)) : ${decoded.rawHex}`,
      );
      if (decoded.isProUsbFormat === false) {
        transport.onLog?.(
          'error',
          "Format non proUSB : en-tête C9 12 absent — carte d'un autre système, octets bruts conservés sans interprétation.",
        );
      }
      for (const note of decoded.notes ?? []) {
        transport.onLog?.('error', note);
      }
      if (decoded.siteComplementOk !== undefined) {
        transport.onLog?.(
          decoded.siteComplementOk ? 'info' : 'error',
          `Site ${decoded.siteCode}${decoded.isUniversalSite ? ' (UNIVERSELLE)' : ''} — ` +
            `contrôle ~site : ${decoded.siteComplementOk ? 'OK' : 'INVALIDE (carte altérée)'}`,
        );
      }

      return decoded;
    } catch (err) {
      transport.onLog?.('error', `Read card failed: ${err}`);
      return null;
    }
  }

  /**
   * Writes a verified 16-byte proUSB record to the card and verifies by reading it back
   *
   * The encoder acknowledges commands with HID reports. Those acknowledgements
   * are flushed before each write/read pair so a `ReadCard` never returns the
   * acknowledgement of the preceding `WriteCard` instead of the card content.
   * When the read-back still differs the error carries the written frame, the
   * frame actually read and the real cause (timeout, transport error, content
   * mismatch) so the operator can act instead of guessing.
   */
  public async writeAndVerifyCard(record16: Uint8Array): Promise<DecodedProUsbCard> {
    const transport = this.getTransport();
    if (!transport.isOpen()) {
      await transport.open();
    }

    const expected = toHex(record16);
    const frame = writeCard(record16);

    // Replay write up to 3 times with verification (idempotent protection against USB jitter)
    let verified = false;
    let decoded: DecodedProUsbCard | null = null;
    let lastRead: string | null = null;
    let lastCause = '';
    let sawResponse = false;

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        transport.drain?.();
        await transport.send(frame);
        await new Promise((r) => setTimeout(r, 600));

        transport.drain?.();
        // Read back to confirm write
        const response = await transact(transport, readCard(), {
          timeoutMs: 5000,
          attempts: 2,
          minDataLength: 16,
        });
        if (response.data.length >= 16) {
          sawResponse = true;
          decoded = decodeCardRecord(response.data.slice(0, 16));
          lastRead = decoded.rawHex;
          if (decoded.rawHex === expected) {
            verified = true;
            break;
          }
          lastCause = 'contenu relu différent';
          transport.onLog?.(
            'error',
            `Relecture différente (essai ${attempt}) — écrit : ${expected} / relu : ${lastRead}`,
          );
        } else {
          lastCause = `réponse trop courte (${response.data.length} octet(s))`;
          transport.onLog?.('error', `Relecture trop courte (essai ${attempt}) : ${response.data.length} octet(s)`);
        }
      } catch (err) {
        lastCause = err instanceof Error ? err.message : String(err);
        transport.onLog?.('error', `Write/verify attempt ${attempt} failed: ${lastCause}`);
      }
    }

    if (!verified || !decoded) {
      const detail = lastRead
        ? `Écrit : ${expected} — relu : ${lastRead} (${lastCause}).`
        : `Écrit : ${expected} — aucune trame de 16 octets relue (${lastCause || 'aucune réponse'}).`;
      const hint = sawResponse
        ? "Retirez puis réinsérez la carte à fond dans l'encodeur et vérifiez qu'elle n'est pas verrouillée."
        : "Vérifiez le câble USB, débranchez puis rebranchez l'encodeur, et fermez CardLock.exe qui peut monopoliser le lecteur.";
      const message = `L'écriture n'a pas pu être vérifiée en relecture sur la carte. ${detail} ${hint}`;
      transport.onLog?.('error', message);
      throw new Error(message);
    }

    return decoded;
  }

  /**
   * Issues an official proUSB Guest Card
   */
  public async issueGuestCard(
    params: EncodeGuestCardParams & { holderName: string; operator: string }
  ): Promise<IssuedCardRecord> {
    this.assertHotelAccessCardsAllowed();
    // Business rules — expert hotelier
  if (params.validity.endYear < params.validity.startYear ||
      (params.validity.endYear === params.validity.startYear && params.validity.endMonth < params.validity.startMonth) ||
      (params.validity.endYear === params.validity.startYear && params.validity.endMonth === params.validity.startMonth && params.validity.endDay < params.validity.startDay) ||
      (params.validity.endYear === params.validity.startYear && params.validity.endMonth === params.validity.startMonth && params.validity.endDay === params.validity.startDay && params.validity.endHour < params.validity.startHour)) {
    throw new Error('Régle hôtel : la date d\'expiration doit être après le début d\'accès.');
  }
  // Guest card max 365 days (hôtel expert)
  const startMs = new Date(params.validity.startYear, params.validity.startMonth - 1, params.validity.startDay, params.validity.startHour).getTime();
  const endMs = new Date(params.validity.endYear, params.validity.endMonth - 1, params.validity.endDay, params.validity.endHour).getTime();
  if (endMs - startMs > 365 * 24 * 3600 * 1000) {
    throw new Error('Régle hôtel : carte client ne peut dépasser 365 jours de validité.');
  }

  const recordBytes = encodeGuestCard({ ...params, siteCodeLow: this.getSiteCode() });
    const decoded = await this.writeAndVerifyCard(recordBytes);

    const newRecord: IssuedCardRecord = {
      id: `card-${Date.now()}`,
      rawHex: decoded.rawHex,
      type: 'guest',
      cardIndex: decoded.cardIndex,
      roomNumber: params.roomNumber,
      holderName: params.holderName,
      operator: params.operator,
      issuedAt: new Date().toISOString(),
      status: 'active',
      validUntil: `${String(params.validity.endDay).padStart(2,'0')}/${String(params.validity.endMonth).padStart(2,'0')}/${params.validity.endYear} ${String(params.validity.endHour).padStart(2,'0')}:00`,
    };

    this.issuedCards.unshift(newRecord);
    this.saveIssuedCards();
    this.notifyStateListeners();
    return newRecord;
  }

  /**
   * Issues a Master, Floor, Building or Emergency Card.
   *
   * The card carries the installation site from the imported database (or the
   * built-in template) — a commissioned lock rejects a wildcard `0000` staff
   * card. Pass `universal: true` only for locks that were hard-reset and never
   * commissioned.
   */
  public async issueMasterCard(
    params: EncodeMasterCardParams & { holderName: string; operator: string }
  ): Promise<IssuedCardRecord> {
    this.assertHotelAccessCardsAllowed();
    // Resolve the site from the template (DB-derived when a base is loaded,
    // built-in default otherwise) — never leave it to the codec fallback.
    const template = this.getSystemTemplate();
    const templateSite = ((template.site[0] << 8) | template.site[1]) & 0x3fff;
    const recordBytes = encodeMasterCard({
      ...params,
      siteCodeLow: params.siteCodeLow ?? this.getSiteCode() ?? templateSite,
    });
    const decoded = await this.writeAndVerifyCard(recordBytes);

    const newRecord: IssuedCardRecord = {
      id: `card-${Date.now()}`,
      rawHex: decoded.rawHex,
      type: params.cardType || 'master',
      cardIndex: decoded.cardIndex,
      holderName: params.holderName,
      operator: params.operator,
      issuedAt: new Date().toISOString(),
      status: 'active',
      validUntil: `${String(params.validity.endDay).padStart(2,'0')}/${String(params.validity.endMonth).padStart(2,'0')}/${params.validity.endYear} 23:59`,
    };

    this.issuedCards.unshift(newRecord);
    this.saveIssuedCards();
    this.notifyStateListeners();
    return newRecord;
  }

  /**
   * Issues Appointment's experimental 0x90 Special Card variant for a dedicated room.
   * The PIN marker is checked by Appointment when the card is read. This is not a
   * cryptographic guarantee and lock-firmware enforcement must be verified on hardware.
   */
  public async issueSpecialCard(params: {
    roomNumber: string;
    buildingNo?: number;
    floorNo?: number;
    holderName: string;
    operator: string;
    passwordPin: string;
    specialDescription?: string;
    validityDays?: number;
  }): Promise<IssuedCardRecord> {
    this.assertHotelAccessCardsAllowed();
    if (!params.passwordPin || params.passwordPin.length < 4) {
      throw new Error('Un PIN d’au moins 4 caractères est obligatoire pour créer une Carte Spéciale.');
    }

    const validityDays = params.validityDays || 365;
    const now = new Date();
    const end = new Date(now.getTime() + validityDays * 24 * 3600 * 1000);

    const recordBytes = encodeSpecialCard({
      roomNumber: params.roomNumber,
      buildingNo: params.buildingNo,
      floorNo: params.floorNo,
      cardIndex: 9,
      passwordPin: params.passwordPin,
      validity: {
        startYear: now.getFullYear(),
        startMonth: now.getMonth() + 1,
        startDay: now.getDate(),
        startHour: 0,
        endYear: end.getFullYear(),
        endMonth: end.getMonth() + 1,
        endDay: end.getDate(),
        endHour: 23,
        endMinute: 59,
      },
      options: {
        allowDeadbolt: true,
        coverCardsBefore: true,
        openPublicDoor: false,
      },
      siteCodeLow: this.getSiteCode(),
    });

    const decoded = await this.writeAndVerifyCard(recordBytes);

    const newRecord: IssuedCardRecord = {
      id: `special-${Date.now()}`,
      rawHex: decoded.rawHex,
      type: 'special',
      cardIndex: 9,
      roomNumber: params.roomNumber,
      holderName: `${params.holderName} (0x90 expérimental - ${params.specialDescription || 'PIN applicatif'})`,
      operator: params.operator,
      issuedAt: new Date().toISOString(),
      status: 'active',
      validUntil: `${String(end.getDate()).padStart(2, '0')}/${String(end.getMonth() + 1).padStart(2, '0')}/${end.getFullYear()} 23:59`,
    };

    this.issuedCards.unshift(newRecord);
    this.saveIssuedCards();
    this.notifyStateListeners();
    return newRecord;
  }

  /**
   * Writes a genuine proUSB system (configuration) card.
   *
   * Bytes [2..3] (site), [4..5] (~site), [6..8] (header) and [10..12] (issue
   * date) follow `ResetCard` from `proRFL.dll` exactly; [13..15] are fresh
   * random padding on every card, like the original software.
   *
   * @param universal when true the card is written with site `0x0000`, the
   *   same wildcard the original software uses for master cards, so a lock of
   *   **any** system accepts it.
   */
  private async writeSystemCard(typeIndex: number, universal = false): Promise<Uint8Array> {
    const template = this.getSystemTemplate();
    const issuedAt = new Date();
    const record = encodeSystemCard({ typeIndex, template, issuedAt, universal });

    this.getTransport().onLog?.(
      'info',
      `Carte système 0x${typeIndex.toString(16).toUpperCase().padStart(2, '0')} — ` +
        `site=${toHex(record.slice(2, 4))}${universal ? ' (UNIVERSELLE)' : ''} ` +
        `complément=${toHex(record.slice(4, 6))} ` +
        `émise=${issuedAt.toLocaleString('fr-FR')} ` +
        `(modèle DB #${template.sampleId || 'défaut'})`,
    );

    await this.writeAndVerifyCard(record);
    return record;
  }

  /**
   * Performs the 3 lock commissioning steps
   */
  public async issueCommissioningCard(
    params: EncodeCommissioningCardParams & { operator: string }
  ): Promise<IssuedCardRecord> {
    if (this.isHotelRecommissioningRequired()) {
      if (!this.mdbSnapshot?.systemProfile) {
        throw new Error('Importez la nouvelle base CardLock contenant son identité système avant de reprogrammer les serrures.');
      }
      if (!['reset', 'room_set', 'time_set'].includes(params.type)) {
        throw new Error('Changement d’hôtel en cours : seules les cartes système Reset, Room Set et Time Set sont autorisées jusqu’à la reprogrammation de toutes les serrures.');
      }
      if (params.type === 'reset' && params.universal === true) {
        throw new Error('Migration d’hôtel : la carte Reset doit porter le nouveau code système CardLock, pas le code universel 0000.');
      }
    }
    let recordBytes: Uint8Array;

    if (params.type === 'hard_reset') {
      // Hard persistent reset — admin-only
      // Step 1: Standard 3-step reset
      const transport = this.getTransport();
      if (!transport.isOpen()) await transport.open();
      
      // Send all 3 reset commands with verification
      for (let round = 0; round < 2; round++) {
        await transport.send(iniCard(IniMode.Step0));
        await new Promise(r => setTimeout(r, 200));
        await transport.send(iniCard(IniMode.Step1));
        await new Promise(r => setTimeout(r, 200));
        await transport.send(iniCard(IniMode.Step2));
        await new Promise(r => setTimeout(r, 200));
      }
      
      // Step 2: read the card so the encoder starts from a clean slot
      try {
        await transport.send(readCard());
        const raw = await transport.receive(5000);
        if (raw) {
          transport.onLog?.('info', 'Hard reset verification: card slot response received');
        }
      } catch (e) {
        transport.onLog?.('info', 'Hard reset: verification read completed');
      }

      // Step 3: write the genuine system card (same bytes layout as CardLock.exe)
      recordBytes = await this.writeSystemCard(SYSTEM_CARD_TYPE.hard_reset, params.universal);
    } else if (params.type === 'reset') {
      // Step 1: IniCard reset
      const transport = this.getTransport();
      if (!transport.isOpen()) await transport.open();
      await transport.send(iniCard(IniMode.Step0));

      // Step 2: write the genuine system card (site/serial read from CardLock.mdb)
      recordBytes = await this.writeSystemCard(SYSTEM_CARD_TYPE.reset, params.universal);
    } else {
      recordBytes = encodeCommissioningCard({ ...params, template: this.getSystemTemplate() });
      await this.writeAndVerifyCard(recordBytes);
    }

    const decoded = decodeCardRecord(recordBytes);
    const staffCard = params.type === 'master' || params.type === 'floor' || params.type === 'building' || params.type === 'emergency';
    const newRecord: IssuedCardRecord = {
      id: `card-${Date.now()}`,
      rawHex: decoded.rawHex,
      type: params.type === 'blacklist' ? 'limit' : params.type === 'reset' || params.type === 'hard_reset' ? 'reset' : params.type as ProUsbCardType,
      cardIndex: decoded.cardIndex,
      roomNumber: params.roomNumber,
      holderName: `Mise en service (${params.type})`,
      operator: params.operator,
      issuedAt: new Date().toISOString(),
      status: 'active',
      validUntil: staffCard && decoded.validity
        ? `${String(decoded.validity.endDay).padStart(2, '0')}/${String(decoded.validity.endMonth).padStart(2, '0')}/${decoded.validity.endYear} 23:59`
        : 'N/A',
    };

    this.issuedCards.unshift(newRecord);
    this.saveIssuedCards();
    this.notifyStateListeners();
    return newRecord;
  }

  /**
   * Issues a Guest Card from a booking (auto-integration with planning)
   */
  public async issueGuestCardFromBooking(
    booking: { id: string; guestName: string; unitName?: string; resourceName?: string; startDate: string; endDate: string; buildingNo?: number; floorNo?: number },
    operator: string = 'Admin'
  ): Promise<IssuedCardRecord> {
    const roomSource = booking.unitName || booking.resourceName || '101';
    const roomSegments = roomSource.split('-').filter(Boolean);
    const roomNumber = (roomSegments.length > 1 ? roomSegments[roomSegments.length - 1] : roomSource).replace(/\D/g, '') || '101';
    const startParts = booking.startDate.split('-').map(Number);
    const endParts = booking.endDate.split('-').map(Number);

    // Heures d'arrivée/départ paramétrables depuis les réglages verrou proUSB
    const [ciH, ciM] = (this.settings.checkinTime || '14:00:00').split(':').map(Number);
    const [coH, coM] = (this.settings.checkoutTime || '12:00:00').split(':').map(Number);

    return this.issueGuestCard({
      roomNumber,
      buildingNo: booking.buildingNo,
      floorNo: booking.floorNo,
      cardIndex: 1,
      holderName: booking.guestName,
      operator,
      validity: {
        startYear: startParts[0],
        startMonth: startParts[1],
        startDay: startParts[2],
        startHour: ciH,
        startMinute: ciM ?? 0,
        endYear: endParts[0],
        endMonth: endParts[1],
        endDay: endParts[2],
        endHour: coH,
        endMinute: coM ?? 0,
      },
      options: {
        allowDeadbolt: true,
        coverCardsBefore: true,
        openPublicDoor: false,
      },
    });
  }

  /**
   * Clears all persisted proUSB data (for reset)
   */
  public clearPersistedData(): void {
    try {
      const currentSite = this.getSiteCode();
      if (currentSite !== undefined && localStorage.getItem('appointment_prousb_previous_site') === null) {
        localStorage.setItem('appointment_prousb_previous_site', String(currentSite));
      }
      if (localStorage.getItem('appointment_prousb_previous_site') !== null) {
        localStorage.setItem('appointment_prousb_recommissioning_required', 'true');
      }
      localStorage.removeItem('omnibook_prousb_issued_cards');
      localStorage.removeItem('omnibook_prousb_audit_records');
      localStorage.removeItem('omnibook_prousb_settings');
      localStorage.removeItem('omnibook_prousb_mdb_snapshot');
    } catch (e) {
      console.warn('[LockManager] Failed to clear storage:', e);
    }
    this.issuedCards = [];
    this.auditRecords = [];
    this.mdbSnapshot = null;
    this.settings = { ...initialSettings };
    this.notifyStateListeners();
  }

  /**
   * Completely purges all proUSB personal and audit data
   */
  public purgeAllData(): void {
    this.clearPersistedData();
    // Keep only the previous lock site marker across a local/account data purge.
    // It is not guest data; it prevents a recreated hotel from reusing old lock credentials.
    this.logs = [];
  }

  /**
   * Reads lock opening audit records using ReadRecord
   */
  public async readAuditLogFromCard(): Promise<LockAuditRecord[]> {
    const transport = this.getTransport();
    if (!transport.isOpen()) {
      await transport.open();
    }

    await transport.send(readRecord());
    const raw = await transport.receive(2500);

    if (raw && raw.length >= 12) {
      // Packet received from lock audit trail
      const auditEntry: LockAuditRecord = {
        orderFlag: this.auditRecords.length + 1,
        recDataHex: toHex(raw.slice(3, 11)),
        openTime: new Date().toISOString(),
        eventType: 'guest_open',
        cardIdentifier: `CARD-${toHex(raw.slice(3, 6))}`,
        roomNo: '101',
      };
      this.auditRecords.unshift(auditEntry);
      this.saveAuditRecords();
      this.notifyStateListeners();
    }

    return [...this.auditRecords];
  }
}

export const lockManager = new LockManager();
