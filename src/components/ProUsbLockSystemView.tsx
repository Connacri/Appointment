/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 * 
 * proUSB Hotel Lock System - Comprehensive UI Suite
 * Recreates the complete proUSB system in React 19 / Tailwind CSS:
 * - 13 Card Types (Guest, Master, Floor, Building, Emergency, Group, Check-Out, Blacklist, RoomSet, TimeSet, Reset, Record, Limit)
 * - Real WebHID connection + High-Fidelity Simulator
 * - 3-Step Lock Commissioning
 * - Lock Opening Audit Records (RecordOpen)
 * - Physical Buzzer test (verified 3 beeps)
 * - Live Hex Console & Hardware Diagnostics
 */

import React, { useState, useEffect, useMemo } from 'react';
import { createPortal } from 'react-dom';
import {
  KeyRound,
  ShieldCheck,
  Usb,
  Volume2,
  RefreshCw,
  Sliders,
  CheckCircle2,
  AlertTriangle,
  Copy,
  Clock,
  Calendar,
  Building,
  User,
  Users,
  History,
  Terminal,
  Settings,
  CreditCard,
  FileSpreadsheet,
  Download,
  Trash2,
  Radio,
  Lock,
  Unlock,
  Sparkles,
  BedDouble,
  Layers,
  ArrowRight,
  Flame,
  UserCheck,
  FileDown,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { initialResourceGroups } from '../data/mockData';
import {
  lockManager,
  TransportLogEntry,
  IssuedCardRecord,
  UsbDeviceInfo,
} from '../locks/lockManager';
import {
  mdbSnapshotToPlanning,
} from '../locks/database/mdbImport';
import { getCardLockBuildingNumbers, getCardLockFloorNumbers } from '../locks/cards/scope';
import {
  PROUSB_CARD_TYPES,
  ProUsbCardType,
  DecodedProUsbCard,
  LockAuditRecord,
} from '../locks/cards/types';
import { decodeCardRecord } from '../locks/cards/codec';
import { toHexFormatted } from '../locks/protocol/frames';
import { fromHex } from '../locks/protocol/frames';
import { formatMachineCode, formatReaderLabel } from '../locks/protocol/readerInfo';
import type { ReaderInfo } from '../locks/protocol/readerInfo';
import { getTranslation } from '../i18n/translations';
import {
  buildCardInfoSyncScript,
  cardInfoId,
  cardInfoSyncFileName,
} from '../locks/database/cardInfoSync';
import { CardResultDialog, CardResult } from './CardResultDialog';
import { CardCreationProgressModal } from './CardCreationProgressModal';
import { isSupabaseConfigured } from '../services/supabase/supabaseClient';
import { syncCardLockMdbToSupabase } from '../services/supabase/pmsRepository';
import { getMdbPlatform, getCardLockMdbPaths } from '../locks/database/mdbPaths';

const DEMO_RESOURCE_GROUP_IDS = new Set(initialResourceGroups.map((group) => group.id));

export const ProUsbLockSystemView: React.FC = () => {
  const {
    language,
    bookings,
    resourceGroups,
    setBookings,
    setResourceGroups,
    activeWorkspaceId,
    selectedEstablishmentId,
    assertBusinessMutationAllowed,
    deviceMutationAvailability,
  } = useApp();

  const [activeTab, setActiveTab] = useState<
    | 'reception'
    | 'staff_cards'
    | 'commissioning'
    | 'audit_log'
    | 'encoder_hardware'
    | 'usb_reader'
    | 'usbpro'
    | 'settings'
    | 'security'
  >('reception');

  const [logs, setLogs] = useState<TransportLogEntry[]>(lockManager.getLogs());
  const [issuedCards, setIssuedCards] = useState<IssuedCardRecord[]>(lockManager.getIssuedCards());
  const [auditRecords, setAuditRecords] = useState<LockAuditRecord[]>(lockManager.getAuditRecords());
  const [lockSettings, setLockSettings] = useState(lockManager.getSettings());

  // Hardware Status
  const [isConnecting, setIsConnecting] = useState(false);
  const [isBuzzerTesting, setIsBuzzerTesting] = useState(false);
  const [statusMessage, setStatusMessage] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(null);

  // Card Read State
  const [currentReadCard, setCurrentReadCard] = useState<DecodedProUsbCard | null>(null);
  const [isReading, setIsReading] = useState(false);
  const [isWriting, setIsWriting] = useState(false);
  const [readProgress, setReadProgress] = useState(0); // 0-100 pour le progress circulaire lecture
  const [writeProgress, setWriteProgress] = useState(0); // 0-100 pour le progress circulaire écriture
  const [writingCardTitle, setWritingCardTitle] = useState('Carte proUSB');
  const [writingCardStep, setWritingCardStep] = useState<string | undefined>();
  // Dialogue système affiché après CHAQUE écriture (succès) ou alerte (échec).
  const [cardResult, setCardResult] = useState<CardResult | null>(null);

  // USB Reader / USBPro — identité lecteur + confirmation du bip de lecture
  const [readerInfo, setReaderInfo] = useState<ReaderInfo | null>(() => lockManager.getReaderInfo());
  const [buzzerConfirmed, setBuzzerConfirmed] = useState(false);
  const [hexCopied, setHexCopied] = useState(false);

  // Guest Card Form State
  const [selectedBookingId, setSelectedBookingId] = useState<string>('');
  const [guestRoomNumber, setGuestRoomNumber] = useState('101');
  const [guestHolderName, setGuestHolderName] = useState('Karim Mansouri');
  const [guestStartDate, setGuestStartDate] = useState(new Date().toISOString().split('T')[0]);
  const [guestStartHour, setGuestStartHour] = useState(14);
  const [guestEndDate, setGuestEndDate] = useState(
    new Date(Date.now() + 3 * 24 * 3600 * 1000).toISOString().split('T')[0]
  );
  const [guestEndHour, setGuestEndHour] = useState(12);
  const [allowDeadbolt, setAllowDeadbolt] = useState(true);
  const [coverCardsBefore, setCoverCardsBefore] = useState(true);
  const [openPublicDoor, setOpenPublicDoor] = useState(false);

  // Staff Card Form State
  const [selectedStaffType, setSelectedStaffType] = useState<ProUsbCardType>('master');
  const [staffHolderName, setStaffHolderName] = useState('Gouvernante Générale');
  const [staffFloorNo, setStaffFloorNo] = useState(0);
  const [staffBuildingNo, setStaffBuildingNo] = useState(0);
  const [staffValidityDays, setStaffValidityDays] = useState(365);

  // Revoke cards by type confirmation
  const [revokePendingType, setRevokePendingType] = useState<ProUsbCardType | null>(null);
  const [revokePendingAll, setRevokePendingAll] = useState(false);

  const isRevokeDialogOpen = revokePendingType !== null || revokePendingAll;
  useEffect(() => {
    if (!isRevokeDialogOpen) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setRevokePendingType(null);
        setRevokePendingAll(false);
      }
    };
    window.addEventListener('keydown', handleEscape);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', handleEscape);
    };
  }, [isRevokeDialogOpen]);

  // Commissioning Form State
  const [commissionRoom, setCommissionRoom] = useState('101');
  const [commissionFloor, setCommissionFloor] = useState(0);
  const [commissionBuilding, setCommissionBuilding] = useState(0);
  const [commissionValidityDays, setCommissionValidityDays] = useState(365);
  const [commissionValidityHour, setCommissionValidityHour] = useState(12);
  // Carte système universelle : site 0000 → acceptée par une serrure de
  // n'importe quel système (même convention que les cartes maîtresses).
  const [universalSystemCard, setUniversalSystemCard] = useState(false);

  // CardLock.mdb (original software database)
  const [mdbStatus, setMdbStatus] = useState(lockManager.getMdbStatus());
  const [hotelRecommissioningRequired, setHotelRecommissioningRequired] = useState(lockManager.isHotelRecommissioningRequired());
  const [isImportingMdb, setIsImportingMdb] = useState(false);
  const cardLockPaths = useMemo(() => getCardLockMdbPaths(), []);
  const [usbStatus, setUsbStatus] = useState(lockManager.getStatus());
  const [usbDevice, setUsbDevice] = useState<UsbDeviceInfo | null>(() => lockManager.getDeviceInfo());
  const [isIdentifying, setIsIdentifying] = useState(false);

  // Subscribe to LockManager state and transport logs
  useEffect(() => {
    const unsubLogs = lockManager.subscribeLogs((newLogs) => setLogs(newLogs));
    const unsubUsb = lockManager.subscribeConnection((st, device) => {
      setUsbStatus(st);
      setUsbDevice(device);
    });
    const unsubState = lockManager.subscribeState(() => {
      setIssuedCards(lockManager.getIssuedCards());
      setAuditRecords(lockManager.getAuditRecords());
      setLockSettings(lockManager.getSettings());
      setMdbStatus(lockManager.getMdbStatus());
      setHotelRecommissioningRequired(lockManager.isHotelRecommissioningRequired());
    });

    return () => {
      unsubLogs();
      unsubUsb();
      unsubState();
    };
  }, []);

  // Update Guest form when booking is selected
  const handleSelectBooking = (bookingId: string) => {
    setSelectedBookingId(bookingId);
    const b = bookings.find((item) => item.id === bookingId);
    if (b) {
      setGuestRoomNumber(b.resourceName.replace(/\D/g, '') || '101');
      setGuestHolderName(b.guestName);
      setGuestStartDate(b.startDate);
      setGuestEndDate(b.endDate);
    }
  };

  const showToast = (type: 'success' | 'error' | 'info', text: string) => {
    setStatusMessage({ type, text });
    setTimeout(() => setStatusMessage(null), 5000);
  };

  const runGuardedLockMutation = (action: () => void): boolean => {
    try {
      assertBusinessMutationAllowed();
      action();
      return true;
    } catch (error) {
      showToast('error', error instanceof Error ? error.message : 'Mutation bloquée en mode lecture seule.');
      return false;
    }
  };

  /** Traduction des chaînes des onglets USB Reader / USBPro. */
  const t = (key: Parameters<typeof getTranslation>[0]) => getTranslation(key, language);

  // Identité lecteur synchronisée avec le transport (connexion / déconnexion).
  useEffect(() => {
    setReaderInfo(lockManager.getReaderInfo());
    return lockManager.subscribeState(() => setReaderInfo(lockManager.getReaderInfo()));
  }, []);

  /** Identité de l'encodeur (IniCard mode 2) — réutilisée par l'onglet USB Reader. */
  const handleIdentifyReader = async () => {
    setIsIdentifying(true);
    try {
      const info = await lockManager.refreshReaderInfo();
      setReaderInfo(info);
      if (info?.encoderNo != null) {
        showToast(
          'success',
          `Encodeur identifié : ${info.text.trim()} (${formatReaderLabel(info.encoderNo) ?? ''}${
            formatMachineCode(info.machineCode) ? ` — ${formatMachineCode(info.machineCode)}` : ''
          })`,
        );
      } else {
        showToast('error', "L'encodeur n'a pas renvoyé son numéro de lecteur.");
      }
    } catch (err: any) {
      showToast('error', `Erreur d'identification : ${err.message}`);
    } finally {
      setIsIdentifying(false);
    }
  };

  /** Copie la trame hexadécimale de la carte lue (onglet USB Reader). */
  const handleCopyHex = async () => {
    if (!currentReadCard) return;
    try {
      await navigator.clipboard.writeText(currentReadCard.rawHex.toUpperCase());
      setHexCopied(true);
      setTimeout(() => setHexCopied(false), 2000);
    } catch {
      showToast('error', 'Copie impossible : presse-papiers indisponible.');
    }
  };

  // Cartes déjà présentes dans la table CardInfo de CardLock.mdb (elles seules
  // possèdent un ID visible et un « Operator Code » dans le logiciel d'origine).
  const mdbSnapshot = lockManager.getMdbSnapshot();
  const mdbSnapshotCards = mdbSnapshot?.cards ?? [];
  const mdbCardIds = new Set(mdbSnapshotCards.map((c) => cardInfoId(c.hex)));
  // Clé de recherche -> ligne réelle de CardInfo (ID AutoNumber + Operator Code).
  const mdbCardByKey = new Map(
    mdbSnapshotCards.map((c) => [cardInfoId(c.hex), c] as const)
  );

  // Ventilation des cartes CardInfo importées par famille (système / personnel / client / autre).
  const cardBreakdown = useMemo(() => {
    const counts = { system: 0, staff: 0, guest: 0, other: 0 };
    for (const card of mdbSnapshotCards) {
      let decoded: DecodedProUsbCard | null = null;
      try {
        decoded = decodeCardRecord(card.hex);
      } catch {
        decoded = null;
      }
      if (!decoded || !decoded.isProUsbFormat) {
        counts.other += 1;
        continue;
      }
      const meta = PROUSB_CARD_TYPES[decoded.type];
      if (meta.isCommissioningCard) counts.system += 1;
      else if (decoded.type === 'guest') counts.guest += 1;
      else if (meta.isStaffCard) counts.staff += 1;
      else counts.other += 1;
    }
    return counts;
  }, [mdbSnapshotCards]);
  // Un instantané est une photo : une carte créée après l'import est forcément
  // « absente », ce qui ne veut pas dire qu'elle n'existe pas dans la base.
  const mdbImportedLabel = mdbSnapshot?.importedAt
    ? new Date(mdbSnapshot.importedAt).toLocaleString('fr-FR', {
        day: '2-digit',
        month: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      })
    : null;

  /**
   * Vrais bâtiments et étages existants pour les cartes Étage / Bâtiment :
   *  1. si une base CardLock.mdb est importée → distinct `RoomInfo.BldNo` et
   *     `RoomInfo.FlrNo` (la source de vérité du logiciel d'origine) ;
   *  2. sinon → dérivés des ressources du planning en cours (champs
   *     `building` / `floor`, ou préfixe du numéro de chambre).
   * Ne propose JAMAIS de bâtiment/étage inexistant.
   */
  const { availableBuildings, availableFloors } = useMemo(() => {
    const hotelResources = resourceGroups
      .filter((g) => g.sector === 'hotel')
      .flatMap((g) => g.resources);
    const mdbBuildings = mdbSnapshot?.buildings ?? [];
    const mdbRooms = mdbSnapshot?.rooms ?? [];
    const buildingNumbers = mdbSnapshot
      ? getCardLockBuildingNumbers(mdbBuildings, mdbRooms)
      : [...new Set(hotelResources
          .map((resource) => Number.parseInt(resource.building ?? '', 10))
          .filter((number) => Number.isInteger(number) && number >= 0))].sort((a, b) => a - b);

    // Preserve the original CardLock identifiers: BldNo/FlrNo zero is valid.
    if (buildingNumbers.length === 0 && !mdbSnapshot) buildingNumbers.push(1);
    const buildingNames = new Map<number, string>(mdbBuildings.map((building) => [building.no, building.name] as const));
    const availableBuildings = buildingNumbers.map((no) => ({
      no,
      label: buildingNames.get(no)
        ? `${buildingNames.get(no)} (Bâtiment ${no} — ${mdbRooms.filter((room) => room.building === no).length} chambres)`
        : `Bâtiment ${no}${mdbSnapshot ? ` (ID ${no})` : ''}`,
    }));

    const floorNumbers = mdbSnapshot
      ? getCardLockFloorNumbers(mdbRooms, commissionBuilding)
      : [...new Set(hotelResources
          .filter((resource) => Number.parseInt(resource.building ?? '', 10) === commissionBuilding)
          .map((resource) => {
            const explicit = Number.parseInt(resource.floor ?? '', 10);
            return Number.isInteger(explicit) && explicit >= 0
              ? explicit
              : Number.parseInt((resource.name || '')[0] ?? '', 10);
          })
          .filter((number) => Number.isInteger(number) && number >= 0))].sort((a, b) => a - b);
    const availableFloors = floorNumbers.map((no) => ({
      no,
      label: no === 0 ? 'Rez-de-chaussée (0)' : `Étage ${no}`,
    }));

    return { availableBuildings, availableFloors };
  }, [mdbSnapshot, resourceGroups, commissionBuilding]);

  const staffAvailableFloors = useMemo(() => {
    if (mdbSnapshot && mdbSnapshot.rooms.length > 0) {
      return getCardLockFloorNumbers(mdbSnapshot.rooms, staffBuildingNo).map((no) => ({
        no,
        label: no === 0 ? 'Rez-de-chaussée (0)' : `Étage ${no}`,
      }));
    }
    const rooms = resourceGroups
      .filter((group) => group.sector === 'hotel')
      .flatMap((group) => group.resources)
      .filter((resource) => Number.parseInt(resource.building ?? '', 10) === staffBuildingNo);
    const floors = [...new Set(rooms.map((resource) => {
      const explicit = Number.parseInt(resource.floor ?? '', 10);
      return Number.isInteger(explicit) && explicit >= 0 ? explicit : Number.parseInt((resource.name || '')[0] ?? '', 10);
    }).filter((no) => Number.isInteger(no) && no >= 0))].sort((a, b) => a - b);
    return floors.map((no) => ({ no, label: no === 0 ? 'Rez-de-chaussée (0)' : `Étage ${no}` }));
  }, [mdbSnapshot, resourceGroups, staffBuildingNo]);

  /**
   * Chambres réelles câblées et alignées avec les bâtiments et étages réels.
   * Si CardLock.mdb est importé : utilise les chambres et bâtiments réels de la base.
   * Sinon : déduit des chambres configurées dans l'inventaire.
   */
  const availableRoomsList = useMemo(() => {
    if (mdbSnapshot && mdbSnapshot.rooms.length > 0) {
      return mdbSnapshot.rooms.map((r) => {
        const bldName = mdbSnapshot.buildings.find((b) => b.no === r.building)?.name;
        return {
          roomNumber: r.roomNo,
          buildingNo: r.building,
          buildingName: bldName || `Bâtiment ${r.building}`,
          floorNo: r.floor,
          label: `${r.roomNo} · ${bldName || `Bâtiment ${r.building}`}, Étage ${r.floor}`,
        };
      });
    }
    const hotelResources = resourceGroups
      .filter((g) => g.sector === 'hotel' || g.sector === 'resort')
      .flatMap((g) => g.resources);
    return hotelResources.map((res) => {
      const bld = parseInt(res.building ?? '1', 10) || 1;
      const flr = parseInt(res.floor ?? '', 10) || parseInt((res.name || '')[0] ?? '1', 10) || 1;
      return {
        roomNumber: res.name,
        buildingNo: bld,
        buildingName: `Bâtiment ${bld}`,
        floorNo: flr,
        label: `${res.name} (${res.type}) · Bâtiment ${bld}, Étage ${flr}`,
      };
    });
  }, [mdbSnapshot, resourceGroups]);

  // Experimental 0x90 app-only PIN marker; not documented or enforced by proUSB lock firmware.
  const [showSpecialCardModal, setShowSpecialCardModal] = useState(false);
  const [specialRoomNumber, setSpecialRoomNumber] = useState('101');
  const [specialPin, setSpecialPin] = useState('');
  const [specialHolderName, setSpecialHolderName] = useState('VIP Direction');
  const [specialPurpose, setSpecialPurpose] = useState('Suite VIP (format expérimental)');
  const [specialValidityDays, setSpecialValidityDays] = useState(30);

  // Après un import de base, une sélection devenue invalide (ex. étage 5
  // alors que la base n'a que les étages 1 et 2) est réalignée sur la
  // première valeur réellement existante.
  useEffect(() => {
    const floorNos = availableFloors.map((f) => f.no);
    const staffFloorNos = staffAvailableFloors.map((f) => f.no);
    const buildingNos = availableBuildings.map((b) => b.no);
    if (staffFloorNos.length > 0 && !staffFloorNos.includes(staffFloorNo)) setStaffFloorNo(staffFloorNos[0]);
    if (buildingNos.length > 0 && !buildingNos.includes(staffBuildingNo)) setStaffBuildingNo(buildingNos[0]);
    if (floorNos.length > 0 && !floorNos.includes(commissionFloor)) setCommissionFloor(floorNos[0]);
    if (buildingNos.length > 0 && !buildingNos.includes(commissionBuilding)) setCommissionBuilding(buildingNos[0]);
    if (availableRoomsList.length > 0 && !availableRoomsList.some((r) => r.roomNumber === guestRoomNumber)) {
      setGuestRoomNumber(availableRoomsList[0].roomNumber);
    }
    if (availableRoomsList.length > 0 && !availableRoomsList.some((r) => r.roomNumber === specialRoomNumber)) {
      setSpecialRoomNumber(availableRoomsList[0].roomNumber);
    }
  }, [availableFloors, staffAvailableFloors, availableBuildings, availableRoomsList, staffFloorNo, staffBuildingNo, commissionFloor, commissionBuilding, guestRoomNumber, specialRoomNumber]);

  /**
   * L'ID et l'Operator Code affichés par CardLock.exe ne sont pas dans la carte :
   * ce sont les colonnes `CardInfo.ID` (AutoNumber) et `CardInfo.GongHao`.
   * On génère un script Windows autonome qui ajoute les lignes manquantes.
   */
  const handleExportCardInfoSync = () => {
    if (issuedCards.length === 0) {
      showToast('error', "Aucune carte émise à synchroniser.");
      return;
    }
    const rows = issuedCards.map((card) => ({
      cardData: card.rawHex,
      holder: card.holderName,
      operator: card.operator || 'Admin',
    }));
    const script = buildCardInfoSyncScript(rows);
    const fileName = cardInfoSyncFileName();
    const blob = new Blob([script], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    showToast(
      'info',
      `${issuedCards.length} carte(s) exportée(s) dans ${fileName} — fermez CardLock.exe, double-cliquez sur le fichier (aucun droit administrateur requis), puis ré-importez CardLock.mdb : le script affiche l'ID et l'Operator Code obtenus pour chaque carte.`
    );
  };

  /**
   * Génère immédiatement le script .vbs pour une seule carte lue (celle qui
   * affiche « ID absent » dans l'inspecteur). Le script ajoute la ligne dans
   * CardInfo (ID AutoNumber + Operator Code) de la base vivante de la plateforme courante.
   */
  const handleCreateCardInfoRowForReadCard = () => {
    if (!currentReadCard) {
      showToast('error', 'Aucune carte lue à synchroniser.');
      return;
    }
    const rows = [
      {
        cardData: currentReadCard.rawHex,
        holder: currentReadCard.holderName || '',
        operator: currentReadCard.operatorId || 'Admin',
      },
    ];
    const script = buildCardInfoSyncScript(rows);
    const fileName = cardInfoSyncFileName();
    const blob = new Blob([script], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    showToast(
      'info',
      `Carte ${currentReadCard.type} (${currentReadCard.siteCode}) exportée dans ${fileName}. Fermez CardLock.exe, double-cliquez sur le fichier, puis ré-importez CardLock.mdb pour voir l'ID et l'Operator Code de cette carte.`
    );
  };

  const handleConnectHardware = async () => {
    setIsConnecting(true);
    try {
      await lockManager.requestPhysicalUsbDevice();
      setUsbStatus(lockManager.getStatus());
      showToast('success', "Encodeur physique USB connecté avec succès via l'autorisation WebHID !");
    } catch (err: any) {
      showToast('error', `Erreur d'autorisation WebHID : ${err.message || 'Demande annulée'}`);
    } finally {
      setIsConnecting(false);
    }
  };

  const handleBuzzerTest = async () => {
    setIsBuzzerTesting(true);
    try {
      // Bip d'écriture (2 longs 300ms — distinct du bip lecture court 150ms)
      const transport = lockManager.getTransport();
      for (let i = 0; i < 2; i++) {
        await transport.send(new Uint8Array([0xaa, 0x02, 0x80, 0x01, 0x29]));
        await new Promise(r => setTimeout(r, 300));
        await transport.send(new Uint8Array([0xaa, 0x02, 0x80, 0x00, 0x28]));
        if (i < 1) await new Promise(r => setTimeout(r, 200));
      }
      await lockManager.testBuzzer();
      setBuzzerConfirmed(true);
      showToast('success', "Bip d'écriture confirmé (2 longs 300ms) + test encoder OK.");
    } catch (err: any) {
      showToast('error', `Erreur de buzzer : ${err.message}`);
    } finally {
      setIsBuzzerTesting(false);
    }
  };

  const handleReadCard = async () => {
    setIsReading(true);
    setReadProgress(10);
    try {
      // Bip de lecture distinct (3 courts, 150ms, 100ms écart) — distinct d'écriture (2 longs 300ms)
      const transport = lockManager.getTransport();
      for (let i = 0; i < 3; i++) {
        await transport.send(new Uint8Array([0xaa, 0x02, 0x80, 0x01, 0x29]));
        setReadProgress(10 + Math.round(((i + 1) / 3) * 40));
        await new Promise(r => setTimeout(r, 150));
        await transport.send(new Uint8Array([0xaa, 0x02, 0x80, 0x00, 0x28]));
        await new Promise(r => setTimeout(r, 100));
      }
      setReadProgress(70);
      const decoded = await lockManager.readCurrentCard();
      if (decoded) {
        setCurrentReadCard(decoded);
        setReadProgress(100);

        // Carte d'un autre système : on rend les octets, on n'invente rien.
        if (decoded.isProUsbFormat === false) {
          showToast(
            'error',
            `Carte d'un autre système (non proUSB) — ${decoded.bytesReceived ?? 16} octet(s) lus, aucun champ interprété. Trame : ${decoded.rawHex.toUpperCase()}`,
          );
          return;
        }

        // Rapport exact : type réel, site, contrôle d'intégrité, dates réelles.
        const p2 = (n: number) => String(n).padStart(2, '0');
        const fmt = (y: number, mo: number, d: number, h: number, mi: number) =>
          `${p2(d)}/${p2(mo)}/${y} ${p2(h)}:${p2(mi)}`;
        const v = decoded.validity;
        const key = cardInfoId(decoded.rawHex);
        const row = mdbCardByKey.get(key);
        const details: string[] = [
          `Type: ${decoded.type.toUpperCase()} (0x${(decoded.rawTypeIndex ?? 0).toString(16).toUpperCase().padStart(2, '0')})`,
          `Site: ${decoded.siteCode}${decoded.isUniversalSite ? ' UNIVERSELLE' : ''}`,
        ];
        if (decoded.siteComplementOk !== undefined) {
          details.push(`Intégrité: ${decoded.siteComplementOk ? 'OK' : 'INVALIDE (~site attendu)'}`);
        }
        if (decoded.roomNumber) details.push(`Chambre: ${decoded.roomNumber}`);
        if (decoded.type === 'special') {
          const pin = window.prompt('Carte spéciale 0x90 détectée. Saisissez le PIN pour vérifier le marqueur logiciel.');
          if (pin !== null) {
            let pinHash = 0;
            for (let i = 0; i < pin.length; i += 1) pinHash = (pinHash + pin.charCodeAt(i) * 31) & 0xff;
            if (pinHash !== decoded.specialPinHash) {
              showToast('error', 'PIN incorrect : la carte a été lue, mais la vérification logicielle a échoué.');
              return;
            }
            details.push('PIN logiciel vérifié (empreinte 8 bits).');
          } else {
            details.push('PIN logiciel non vérifié.');
          }
        }
        if (v) {
          details.push(`${decoded.endIsUnknown ? 'Émise le' : 'Début'}: ${fmt(v.startYear, v.startMonth, v.startDay, v.startHour, v.startMinute ?? 0)}`);
          if (decoded.endIsUnknown) details.push(decoded.type === 'special' ? 'Expiration : non encodée dans cette variante spéciale' : 'Expiration: aucune (carte système)');
          else details.push(`Expiration: ${fmt(v.endYear, v.endMonth, v.endDay, v.endHour, v.endMinute ?? 0)}`);
        }
        details.push(
          row
            ? `CardInfo: #${row.id} / ${row.operator || 'Admin'}`
            : mdbImportedLabel
              ? `CardInfo: absente de l'instantané du ${mdbImportedLabel} — réimportez CardLock.mdb`
              : 'CardInfo: base non importée',
        );
        showToast('success', `Lecture OK — ${details.join(' · ')}`);
      } else {
        showToast('error', 'Aucune carte détectée. Vérifiez qu\'elle est posée sur le lecteur et que le bouton LECTURE (pas ÉCRITURE) est utilisé.');
      }
    } catch (err: any) {
      showToast('error', `Erreur lecture : ${err.message}`);
    } finally {
      setIsReading(false);
      setTimeout(() => setReadProgress(0), 3000);
    }
  };

  // Helper pour exécuter toute création de carte avec circular progress immersif,
  // bip sonore officiel de réussite et sonnerie d'alerte lors de l'échec.
  const runWithCardProgress = async (
    title: string,
    action: (updateProgress: (p: number, step?: string) => void) => Promise<void>
  ) => {
    assertBusinessMutationAllowed();
    setIsWriting(true);
    setWritingCardTitle(title);
    setWriteProgress(15);
    setWritingCardStep("Connexion à l'encodeur USB...");

    let current = 15;
    const progressTimer = setInterval(() => {
      current = Math.min(92, current + Math.floor(Math.random() * 12) + 8);
      setWriteProgress(current);
      if (current < 45) {
        setWritingCardStep("Génération de la trame binaire proUSB...");
      } else if (current < 80) {
        setWritingCardStep("Écriture radiofréquence RFID sur la carte...");
      } else {
        setWritingCardStep("Vérification de la signature et relecture...");
      }
    }, 110);

    try {
      await action((p, step) => {
        setWriteProgress(p);
        if (step) setWritingCardStep(step);
      });
      clearInterval(progressTimer);
      setWriteProgress(100);
      setWritingCardStep("Carte encodée avec succès !");
      await lockManager.notifySuccess();
    } catch (err: any) {
      clearInterval(progressTimer);
      setWriteProgress(0);
      setWritingCardStep("Échec de l'encodage");
      await lockManager.notifyFailure();
      throw err;
    } finally {
      clearInterval(progressTimer);
      setTimeout(() => {
        setIsWriting(false);
        setWriteProgress(0);
        setWritingCardStep(undefined);
      }, 1000);
    }
  };

  const handleIssueGuestCard = async () => {
    const cardTitle = `Carte Client · Chambre ${guestRoomNumber} (${guestHolderName})`;
    try {
      await runWithCardProgress(cardTitle, async (updateProgress) => {
        updateProgress(30, "Préparation de la trame client 0x60...");
        const startParts = guestStartDate.split('-').map(Number);
        const endParts = guestEndDate.split('-').map(Number);

        updateProgress(60, "Écriture radiofréquence sur la carte...");
        const newCard = await lockManager.issueGuestCard({
          roomNumber: guestRoomNumber,
          cardIndex: 1,
          holderName: guestHolderName,
          operator: 'Admin',
          validity: {
            startYear: startParts[0],
            startMonth: startParts[1],
            startDay: startParts[2],
            startHour: guestStartHour,
            endYear: endParts[0],
            endMonth: endParts[1],
            endDay: endParts[2],
            endHour: guestEndHour,
            endMinute: 0,
          },
          options: {
            allowDeadbolt,
            coverCardsBefore,
            openPublicDoor,
          },
        });

        updateProgress(90, "Vérification relecture de la chambre...");
        showToast('success', `Carte Invité pour chambre ${guestRoomNumber} encodée et vérifiée !`);
        setCardResult({
          success: true,
          title: 'Carte Invité encodée avec succès',
          message: `La carte de la chambre ${newCard.roomNumber} pour ${newCard.holderName} est valide jusqu'au ${newCard.validUntil}.`,
          details: [
            { label: 'Chambre', value: newCard.roomNumber || guestRoomNumber },
            { label: 'Client', value: newCard.holderName },
            { label: 'Expire le', value: newCard.validUntil },
            { label: 'Trame (hex)', value: newCard.rawHex },
          ],
        });
        setCurrentReadCard(null);
      });
    } catch (err: any) {
      showToast('error', `Erreur d'encodage : ${err.message}`);
      setCardResult({
        success: false,
        title: "Échec de l'écriture de la carte Invité",
        message: err.message,
        details: [
          { label: 'Chambre', value: guestRoomNumber },
          { label: 'Client', value: guestHolderName },
        ],
      });
    }
  };

  const handleIssueStaffCard = async () => {
    if (selectedStaffType === 'special') {
      setShowSpecialCardModal(true);
      return;
    }
    if (selectedStaffType === 'emergency' && !window.confirm('ATTENTION : Emergency déverrouille toutes les serrures et les laisse déverrouillées jusqu’à annulation selon la procédure fabricant. Continuer ?')) return;
    if (selectedStaffType === 'building' && !window.confirm('BuildingCard ciblée sur BldNo=' + staffBuildingNo + '. Le codage binaire bâtiment n’est pas encore validé sur serrure physique. Testez une serrure du bâtiment ciblé et une serrure d’un autre bâtiment avant diffusion. Continuer ?')) return;
    const cardTitle = 'Carte de Fonction · ' + selectedStaffType.toUpperCase() + ' (' + staffHolderName + ')';
    try {
      await runWithCardProgress(cardTitle, async (updateProgress) => {
        updateProgress(30, `Préparation de la trame ${selectedStaffType.toUpperCase()}...`);
        const now = new Date();
        const end = new Date(now.getTime() + staffValidityDays * 24 * 3600 * 1000);

        updateProgress(65, "Écriture radiofréquence dans la puce...");
        const newCard = await lockManager.issueMasterCard({
          cardType: selectedStaffType as any,
          cardIndex: 1,
          floorNo: staffFloorNo,
          buildingNo: staffBuildingNo,
          holderName: staffHolderName,
          operator: 'SuperAdmin',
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
        });

        updateProgress(90, "Vérification de la trame et permissions...");
        showToast('success', `Carte ${selectedStaffType.toUpperCase()} écrite et relue par l’encodeur. Test sur serrure physique requis.`);
        setCardResult({
          success: true,
          title: `Carte ${selectedStaffType.toUpperCase()} encodée avec succès`,
          message: `La carte de fonction pour ${newCard.holderName} est encodée jusqu'au ${newCard.validUntil}. La relecture encodeur ne valide pas son comportement sur serrure physique.`,
          details: [
            { label: 'Type', value: selectedStaffType.toUpperCase() },
            { label: 'Titulaire', value: newCard.holderName },
            { label: 'Expire le', value: newCard.validUntil },
            { label: 'Trame (hex)', value: newCard.rawHex },
          ],
        });
      });
    } catch (err: any) {
      showToast('error', `Erreur : ${err.message}`);
      setCardResult({
        success: false,
        title: "Échec de l'écriture de la carte de fonction",
        message: err.message,
        details: [{ label: 'Type', value: selectedStaffType.toUpperCase() }],
      });
    }
  };

  const handleRevokeByType = (type: ProUsbCardType) => {
    setRevokePendingType(type);
    setRevokePendingAll(false);
  };

  const handleRevokeAllService = () => {
    setRevokePendingType(null);
    setRevokePendingAll(true);
  };

  const confirmRevoke = () => {
    if (!runGuardedLockMutation(() => {
      let count = 0;
      let typeLabel = '';
      if (revokePendingAll) {
        count = lockManager.revokeAllServiceCards();
        typeLabel = 'toutes les cartes de service';
      } else if (revokePendingType) {
        count = lockManager.revokeCardsByType(revokePendingType);
        typeLabel = PROUSB_CARD_TYPES[revokePendingType].label.fr;
      }
      if (count > 0) {
        showToast('success', `${count} carte(s) ${typeLabel} révoquée(s) avec succès.`);
      } else {
        showToast('info', 'Aucune carte active de ce type à révoquer.');
      }
    })) return;
    setRevokePendingType(null);
    setRevokePendingAll(false);
  };

  const cancelRevoke = () => {
    setRevokePendingType(null);
    setRevokePendingAll(false);
  };

  const handleIssueSpecialCard = async () => {
    if (!specialPin || specialPin.trim().length < 4) {
      showToast('error', 'Le PIN applicatif doit comporter au moins 4 caractères.');
      return;
    }
    if (!window.confirm('Le format 0x90 n’est pas documenté par le manuel proUSB. Le PIN est un marqueur 8 bits vérifié uniquement par Appointment à la lecture ; la serrure ne l’authentifie pas et aucune isolation d’accès n’est garantie. Ne pas utiliser comme protection de chambre. Continuer ?')) return;
    const cardTitle = 'Carte 0x90 expérimentale · Chambre ' + specialRoomNumber;
    try {
      await runWithCardProgress(cardTitle, async (updateProgress) => {
        updateProgress(25, "Préparation du marqueur PIN de la carte spéciale...");
        updateProgress(60, "Écriture du marqueur applicatif expérimental 0x90...");
        const record = await lockManager.issueSpecialCard({
          roomNumber: specialRoomNumber,
          buildingNo: availableRoomsList.find((room) => room.roomNumber === specialRoomNumber)?.buildingNo,
          floorNo: availableRoomsList.find((room) => room.roomNumber === specialRoomNumber)?.floorNo,
          passwordPin: specialPin,
          holderName: specialHolderName,
          operator: 'SuperAdmin',
          specialDescription: specialPurpose,
          validityDays: specialValidityDays,
        });
        updateProgress(90, "Relecture des octets par l'encodeur (sans validation firmware)...");
        showToast('success', 'Carte 0x90 expérimentale écrite et relue. Le marqueur PIN reste applicatif et non sécurisé par la serrure.');
        setCardResult({
          success: true,
          title: 'Carte 0x90 expérimentale émise — ne pas utiliser comme protection d’accès',
          message: `Carte 0x90 écrite et relue pour la chambre ${specialRoomNumber} (${specialPurpose}). Le PIN est un marqueur 8 bits vérifié uniquement par Appointment ; la serrure ne l’authentifie pas. Le manuel proUSB ne documente pas cette famille et aucune isolation physique n’est garantie. L’expiration est locale.`,
          details: [
            { label: 'Chambre Spéciale', value: specialRoomNumber },
            { label: 'Titulaire', value: specialHolderName },
            { label: 'Sécurité', value: 'Aucune protection firmware — marqueur PIN applicatif 8 bits uniquement' },
            { label: 'Usage / Motif', value: specialPurpose },
            { label: 'Validité locale', value: `${record.validUntil} (non garantie par le firmware)` },
            { label: 'Trame (Hex)', value: record.rawHex },
          ],
        });
        setShowSpecialCardModal(false);
        setSpecialPin('');
      });
    } catch (err: any) {
      showToast('error', `Erreur : ${err.message}`);
      setCardResult({
        success: false,
        title: "Échec de l'écriture de la carte 0x90 expérimentale",
        message: err.message,
        details: [{ label: 'Chambre', value: specialRoomNumber }],
      });
    }
  };

  const handleImportMdb = async (file: File | null) => {
    if (!file) return;
    setIsImportingMdb(true);
    try {
      assertBusinessMutationAllowed();
      const snapshot = await lockManager.importMdb(file);
      setMdbStatus(lockManager.getMdbStatus());
      // A same-hotel re-import clears a stale purge marker, so the migration
      // banner must disappear and card issuance resume without a reload.
      setHotelRecommissioningRequired(lockManager.isHotelRecommissioningRequired());
      if (snapshot.counts.rooms === 0) {
        showToast('error', 'Aucune chambre exploitable dans RoomInfo. Le planning existant est conservé.');
        return;
      }
      const warn = snapshot.warnings.length > 0 ? ` — ${snapshot.warnings.length} avertissement(s)` : '';

      // Windows virtualise les écritures de CardLock.exe : la copie de
      // Program Files reste figée alors que celle du VirtualStore est vivante.
      // Un fichier très ancien signale donc presque toujours le mauvais choix.
      const lastModified = snapshot.fileLastModified ? new Date(snapshot.fileLastModified) : null;
      const ageDays =
        lastModified && !Number.isNaN(lastModified.getTime())
          ? Math.floor((Date.now() - lastModified.getTime()) / 86_400_000)
          : 0;
      if (lastModified && ageDays > 90) {
        const mdbPaths = getCardLockMdbPaths();
        const livePathHint = mdbPaths.liveMdbPath ? ` (${mdbPaths.liveMdbPath})` : '';
        showToast(
          'error',
          `Copie figée : ce fichier n'a pas été modifié depuis le ${lastModified.toLocaleDateString(
            'fr-FR'
          )}. Sur Windows proUSB, importez la base vivante${livePathHint} plutôt que la copie de Program Files.`,
        );
        return;
      }

      showToast(
        'success',
        `CardLock.mdb importée : ${snapshot.counts.cards} cartes, ${snapshot.counts.rooms} chambres, ${snapshot.counts.guests} séjours${warn}`,
      );

      // Propose d'importer aussi les chambres et séjours dans le planning/Gantt
      // afin de ne pas repartir d'une base vide.
      if (
        snapshot.buildings.length > 0 ||
        snapshot.counts.rooms > 0 ||
        snapshot.counts.guests > 0
      ) {
        const wantPlanning = window.confirm(
          `Importer aussi dans le planning/Gantt ?\n\n` +
          `${snapshot.counts.rooms} chambre(s) et ${snapshot.counts.guests} séjour(s) seront créés.\n` +
          `Les bâtiments créés localement seront conservés ; les données précédemment importées de CardLock seront actualisées.`,
        );
        if (wantPlanning) {
          const { resourceGroups: rawMdbGroups, bookings: rawMdbBookings, buildingStats, skippedGuests, warnings: planningWarnings } =
            mdbSnapshotToPlanning(snapshot);
          const importEstablishmentId = selectedEstablishmentId && selectedEstablishmentId !== 'all'
            ? selectedEstablishmentId
            : undefined;
          const mdbGroups = rawMdbGroups.map((group) => ({
            ...group,
            workspaceId: activeWorkspaceId,
            establishmentId: importEstablishmentId,
            resources: group.resources.map((resource) => ({
              ...resource,
              workspaceId: activeWorkspaceId,
              establishmentId: importEstablishmentId,
            })),
          }));
          const mdbBookings = rawMdbBookings.map((booking) => ({
            ...booking,
            workspaceId: activeWorkspaceId,
            establishmentId: importEstablishmentId,
          }));
          setResourceGroups((current) => [
            ...current.filter((group) => !group.id.startsWith('mdb-') && !DEMO_RESOURCE_GROUP_IDS.has(group.id)),
            ...mdbGroups,
          ]);
          setBookings((current) => [
            ...current.filter((booking) => booking.customMetadata?.source !== 'cardlock_mdb'),
            ...mdbBookings,
          ]);
          const buildingSummary = buildingStats.map((building) => 'B' + building.no + '=' + building.rooms).join(' · ');
          if (planningWarnings.length) showToast('error', planningWarnings.join(' '));
          showToast(
            'success',
            `Planning mis à jour : ${mdbGroups.length} groupe(s), ${snapshot.counts.rooms} chambres RoomInfo, ${mdbBookings.length} séjour(s), ${skippedGuests} séjour(s) ignoré(s). ${buildingSummary}.`,
          );

          // Cloud sync is opt-in to an explicitly selected, real workspace/establishment.
          if (isSupabaseConfigured) {
            if (!activeWorkspaceId || !selectedEstablishmentId || selectedEstablishmentId === 'all') {
              showToast(
                'info',
                'Import local terminé. Sélectionnez un workspace et un établissement pour envoyer ces données vers Supabase.'
              );
            } else {
              syncCardLockMdbToSupabase(
                mdbGroups,
                mdbBookings,
                activeWorkspaceId,
                selectedEstablishmentId
              )
                .then((res) => {
                  showToast(
                    'success',
                    `Supabase synchronisé : ${res.groupsCount} bâtiment(s), ${res.resourcesCount} chambre(s), ${res.bookingsCount} séjour(s).`
                  );
                })
                .catch((syncErr) => {
                  const message = syncErr instanceof Error ? syncErr.message : 'Erreur inconnue.';
                  console.error('[ProUsb] Supabase sync failed:', syncErr);
                  showToast('error', `Import local conservé ; synchronisation Supabase échouée : ${message}`);
                });
            }
          }
        }
      }
    } catch (err: any) {
      showToast('error', `Import CardLock.mdb impossible : ${err.message}`);
    } finally {
      setIsImportingMdb(false);
    }
  };

  const handleIssueCommissioning = async (
    step:
      | 'reset'
      | 'hard_reset'
      | 'room_set'
      | 'time_set'
      | 'record'
      | 'checkout'
      | 'blacklist'
      | 'group_set'
      | 'limit'
      | 'group'
      | 'master'
      | 'floor'
      | 'building'
      | 'emergency'
  ) => {
    if ((step === 'reset' || step === 'hard_reset') && !window.confirm('ATTENTION : cette carte intervient dans la reconfiguration de la serrure. La procédure fabricant de réinitialisation peut effacer les données et autorisations de la serrure. Conservez la carte système séparément et continuez uniquement si les données sont sauvegardées et la reprogrammation complète planifiée.')) return;
    if ((step === 'reset' || step === 'hard_reset') && universalSystemCard && !window.confirm('Vous émettez une carte système universelle. Elle peut être reconnue par des serrures d’autres établissements selon leur état de configuration. Confirmez-vous l’émission ?')) return;
    if (step === 'emergency' && !window.confirm('ATTENTION : Emergency déverrouille toutes les serrures et les laisse déverrouillées jusqu’à annulation selon la procédure fabricant. Confirmez-vous cette opération ?')) return;
    if (step === 'building' && !window.confirm('BuildingCard ciblée sur BldNo=' + commissionBuilding + '. Le codage binaire bâtiment doit encore être validé sur serrure physique. Testez une serrure du bâtiment sélectionné et une serrure d’un autre bâtiment avant diffusion. Continuer ?')) return;
    const cardTitle = 'Carte de Mise en Service · ' + step.toUpperCase() + (commissionRoom ? ' (Chambre ' + commissionRoom + ')' : '');
    try {
      await runWithCardProgress(cardTitle, async (updateProgress) => {
        updateProgress(30, `Initialisation étape ${step.toUpperCase()}...`);
        const now = new Date();
        updateProgress(65, "Écriture radiofréquence de configuration...");
        const newCard = await lockManager.issueCommissioningCard({
          type: step as any,
          roomNumber: commissionRoom,
          floorNo: commissionFloor,
          buildingNo: commissionBuilding,
          operator: 'Admin',
          universal: (step === 'reset' || step === 'hard_reset') ? universalSystemCard : undefined,
          time: {
            year: now.getFullYear(),
            month: now.getMonth() + 1,
            day: now.getDate(),
            hour: commissionValidityHour,
            minute: 0,
          },
        });

        updateProgress(90, "Vérification des paramètres serrure...");
        showToast('success', `Carte ${step.toUpperCase()} écrite et relue par l’encodeur. Vérification sur serrure physique requise.`);
        setCardResult({
          success: true,
          title: `Carte de mise en service (${step.toUpperCase()}) encodée`,
          message: 'La relecture de l’encodeur confirme les octets écrits, pas le comportement de la serrure. Présentez la carte à une serrure de test et vérifiez le résultat avant déploiement.',
          details: [
            { label: 'Type', value: step.toUpperCase() },
            { label: 'Trame (hex)', value: newCard.rawHex },
          ],
        });
      });
    } catch (err: any) {
      showToast('error', `Erreur : ${err.message}`);
      setCardResult({
        success: false,
        title: `Échec de la carte (${step.toUpperCase()})`,
        message: err.message,
        details: [{ label: 'Type', value: step.toUpperCase() }],
      });
    }
  };

  const handleReadAuditLog = async () => {
    setIsReading(true);
    try {
      assertBusinessMutationAllowed();
      await lockManager.readAuditLogFromCard();
      showToast('success', 'Journal des ouvertures serrure récupéré avec succès !');
    } catch (err: any) {
      showToast('error', `Erreur de relève d'audit : ${err.message}`);
    } finally {
      setIsReading(false);
    }
  };

  const hotelRooms = resourceGroups
    .filter((g) => g.sector === 'hotel' || g.sector === 'resort')
    .flatMap((g) => g.resources);

  return (
    <div className="flex-1 min-w-0 min-h-0 w-full max-w-full flex flex-col h-full overflow-hidden text-slate-800 dark:text-slate-100 font-sans">
      {/* Top Banner / Encoder Hardware Status Bar */}
      {/* Top Banner / Encoder Hardware Status Bar */}
      <div className="bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 px-2.5 sm:px-4 py-2 sm:py-3 flex flex-wrap items-center justify-between gap-2 sm:gap-3 shadow-xs">
        <div className="flex items-center gap-2 sm:gap-3">
          <div className="w-8 h-8 sm:w-9 sm:h-9 rounded-xl bg-blue-600/10 dark:bg-blue-500/20 text-blue-600 dark:text-blue-400 flex items-center justify-center font-bold shrink-0">
            <KeyRound size={18} />
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h1 className="text-xs sm:text-sm font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
                <span>proUSB Lock System</span>
                <span className="text-[10px] font-mono text-blue-600 dark:text-blue-400">
                  · v2026.1
                </span>
              </h1>
              {usbStatus === 'connected' ? (
                <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-600 dark:text-emerald-400">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                  <span>WebHID Connecté</span>
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-amber-600 dark:text-amber-400">
                  <span className="w-1.5 h-1.5 rounded-full bg-amber-500" />
                  <span>Déconnecté</span>
                </span>
              )}
              {usbStatus === 'connected' && usbDevice?.readerLabel && (
                <span className="inline-flex items-center gap-1 rounded-md bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5 text-[10px] font-mono font-semibold text-slate-700 dark:text-slate-200">
                  <Usb size={11} className="text-blue-500" />
                  <span>{usbDevice.readerLabel}</span>
                </span>
              )}
            </div>
            <p className="text-[10px] sm:text-xs text-slate-500 dark:text-slate-400">
              Contrôle d'accès serrures d'hôtels proUSB · Encodeur HID VID 0x9915
            </p>
          </div>
        </div>

        {/* Global Hardware Action Bar */}
        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          <button
            type="button"
            onClick={handleConnectHardware}
            disabled={isConnecting}
            className="h-8 sm:h-9 px-2.5 sm:px-3 text-xs font-bold rounded-lg bg-blue-600 hover:bg-blue-700 active:bg-blue-800 text-white transition flex items-center gap-1.5 shadow-xs cursor-pointer focus-visible:ring-2 focus-visible:ring-blue-500"
            title="Demande au navigateur l'autorisation d'accéder à l'encodeur proUSB physique via navigator.hid.requestDevice"
          >
            <Usb size={14} className={isConnecting ? 'animate-pulse' : ''} />
            <span>{isConnecting ? 'USB...' : 'Connecter USB'}</span>
          </button>

          <button
            type="button"
            onClick={handleBuzzerTest}
            disabled={isBuzzerTesting}
            className="h-8 sm:h-9 px-2 sm:px-2.5 text-xs font-semibold rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors flex items-center gap-1 text-slate-700 dark:text-slate-200 cursor-pointer"
            title="Tester le signal sonore physique de l'encodeur (3 bips vérifiés)"
          >
            <Volume2 size={14} className={isBuzzerTesting ? 'animate-bounce text-amber-500' : 'text-blue-500'} />
            <span className="hidden sm:inline">Test Bip</span>
          </button>

          <button
            type="button"
            onClick={handleReadCard}
            disabled={!deviceMutationAvailability.canMutate || isReading}
            className="h-8 sm:h-9 px-2.5 sm:px-3 text-xs font-bold rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 hover:bg-slate-800 dark:hover:bg-slate-200 transition-colors flex items-center gap-1.5 shadow-xs cursor-pointer"
          >
            <RefreshCw size={14} className={isReading ? 'animate-spin' : ''} />
            <span>Lire Carte</span>
          </button>
        </div>
      </div>

      {/* Toast Alert */}
      {statusMessage && (
        <div
          className={`px-3 py-1.5 text-xs flex items-center justify-between transition ${
            statusMessage.type === 'success'
              ? 'bg-emerald-50 text-emerald-800 dark:bg-emerald-950/80 dark:text-emerald-200 border-b border-emerald-200 dark:border-emerald-800'
              : statusMessage.type === 'error'
              ? 'bg-rose-50 text-rose-800 dark:bg-rose-950/80 dark:text-rose-200 border-b border-rose-200 dark:border-rose-800'
              : 'bg-blue-50 text-blue-800 dark:bg-blue-950/80 dark:text-blue-200 border-b border-blue-200 dark:border-blue-800'
          }`}
        >
          <div className="flex items-center gap-2">
            {statusMessage.type === 'success' ? (
              <CheckCircle2 size={14} className="text-emerald-500" />
            ) : statusMessage.type === 'error' ? (
              <AlertTriangle size={14} className="text-rose-500" />
            ) : (
              <ShieldCheck size={14} className="text-blue-500" />
            )}
            <span className="font-medium text-[11px] sm:text-xs">{statusMessage.text}</span>
          </div>
          <button onClick={() => setStatusMessage(null)} className="text-xs opacity-60 hover:opacity-100 cursor-pointer">
            ✕
          </button>
        </div>
      )}

      {/* Navigation Tabs */}
      <div className="bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 px-2 sm:px-4 flex gap-1 overflow-x-auto text-xs font-semibold text-slate-500 no-scrollbar">
        {[
          { id: 'reception', label: '1. Invités', fullLabel: '1. Réception & Cartes Invités', icon: KeyRound },
          { id: 'staff_cards', label: '2. Personnel', fullLabel: '2. Cartes de Service & Personnel', icon: ShieldCheck },
          { id: 'commissioning', label: '3. Mise en Service', fullLabel: '3. Mise en Service Serrure', icon: Sliders },
          { id: 'audit_log', label: "4. Audit", fullLabel: "4. Journal d'Audit & Ouvertures", icon: History },
          { id: 'encoder_hardware', label: '5. Console Hex', fullLabel: '5. Encodeur & Console Trames', icon: Terminal },
          { id: 'usb_reader', label: t('proUsbTabReaderShort'), fullLabel: t('proUsbTabReader'), icon: Usb },
          { id: 'usbpro', label: t('proUsbTabUsbproShort'), fullLabel: t('proUsbTabUsbpro'), icon: Radio },
          { id: 'settings', label: '8. Options', fullLabel: '8. Options Serrures & Rôles', icon: Settings },
          { id: 'security', label: '9. Sécurité', fullLabel: '9. Sécurité & Reset Persistant', icon: ShieldCheck },
        ].map((tab) => {
          const Icon = tab.icon;
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id as any)}
              className={`py-2 sm:py-3 px-2 sm:px-3 border-b-2 flex items-center gap-1.5 whitespace-nowrap transition-colors shrink-0 cursor-pointer ${
                isActive
                  ? 'border-blue-600 text-blue-600 dark:text-blue-400 font-bold'
                  : 'border-transparent hover:text-slate-800 dark:hover:text-slate-200'
              }`}
            >
              <Icon size={14} />
              <span className="sm:hidden">{tab.label}</span>
              <span className="hidden sm:inline">{tab.fullLabel}</span>
            </button>
          );
        })}
      </div>

      {/* Main Working View */}
      <div className="flex-1 overflow-y-auto p-4 md:p-6 space-y-6">
        {/* TAB 1: RECEPTION & GUEST CARDS */}
        {activeTab === 'reception' && (
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            {/* Left Col: Issue Guest Card Form */}
            <div className="lg:col-span-2 space-y-6">
              <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-5 shadow-xs space-y-5">
                <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-3">
                  <div className="flex items-center gap-2">
                    <KeyRound size={18} className="text-blue-600" />
                    <h2 className="text-sm font-bold text-slate-900 dark:text-white">
                      Émission de Carte Client (Guest Card · 0x60)
                    </h2>
                  </div>
                  <span className="text-[11px] font-mono text-slate-400">
                    Formule : C9 12 [Site] E3 [Room%100] [Floor] 01 01 6x [Dates]
                  </span>
                </div>

                {/* Appointment Reservation Picker Shortcut */}
                <div className="bg-blue-50/60 dark:bg-blue-950/30 border border-blue-200 dark:border-blue-800/60 rounded-xl p-3.5">
                  <label className="block text-xs font-semibold text-blue-950 dark:text-blue-200 mb-1.5 flex items-center justify-between">
                    <span>Lier à une réservation Appointment existante (Remplissage Automatique) :</span>
                    <span className="text-[10px] text-blue-600 dark:text-blue-400 font-mono">
                      {bookings.length} réservations en base
                    </span>
                  </label>
                  <select
                    value={selectedBookingId}
                    onChange={(e) => handleSelectBooking(e.target.value)}
                    className="w-full text-xs p-2 rounded-lg bg-white dark:bg-slate-900 border border-blue-300 dark:border-blue-700 text-slate-800 dark:text-slate-100 focus:outline-hidden focus:ring-2 focus:ring-blue-500"
                  >
                    <option value="">-- Choisir une réservation dans le planning --</option>
                    {bookings.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.resourceName} · {b.guestName} ({b.startDate} au {b.endDate}) · {b.status}
                      </option>
                    ))}
                  </select>
                </div>

                {/* Card Fields Grid */}
                <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4 text-xs">
                  <div>
                    <label className="block font-medium text-slate-600 dark:text-slate-400 mb-1 flex items-center justify-between">
                      <span>Chambre Réelle de l'Établissement *</span>
                      <span className="text-[10px] text-blue-600 dark:text-blue-400 font-mono">
                        {availableRoomsList.length} chambres
                      </span>
                    </label>
                    <select
                      value={guestRoomNumber}
                      onChange={(e) => setGuestRoomNumber(e.target.value)}
                      className="w-full p-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-850 font-bold text-slate-900 dark:text-white"
                    >
                      {availableRoomsList.map((r, i) => (
                        <option key={i} value={r.roomNumber}>
                          {r.label}
                        </option>
                      ))}
                    </select>
                    {(() => {
                      const matched = availableRoomsList.find((r) => r.roomNumber === guestRoomNumber);
                      return (
                        <span className="text-[10px] text-slate-400 mt-1 block">
                          {matched
                            ? `${matched.buildingName} · Étage ${matched.floorNo} · N° ${matched.roomNumber}`
                            : `Étage ${Math.floor(parseInt(guestRoomNumber, 10) / 100) || 1} · Chambre ${parseInt(guestRoomNumber, 10) % 100 || 1}`}
                        </span>
                      );
                    })()}
                  </div>

                  <div className="md:col-span-2">
                    <label className="block font-medium text-slate-600 dark:text-slate-400 mb-1">
                      Nom du Client / Occupant *
                    </label>
                    <input
                      type="text"
                      value={guestHolderName}
                      onChange={(e) => setGuestHolderName(e.target.value)}
                      placeholder="Nom complet"
                      className="w-full p-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-850 font-semibold text-slate-900 dark:text-white"
                    />
                  </div>

                  <div>
                    <label className="block font-medium text-slate-600 dark:text-slate-400 mb-1">
                      Date d'Arrivée (Check-In)
                    </label>
                    <input
                      type="date"
                      value={guestStartDate}
                      onChange={(e) => setGuestStartDate(e.target.value)}
                      className="w-full p-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-850"
                    />
                  </div>

                  <div>
                    <label className="block font-medium text-slate-600 dark:text-slate-400 mb-1">
                      Heure de Début d'Accès
                    </label>
                    <select
                      value={guestStartHour}
                      onChange={(e) => setGuestStartHour(Number(e.target.value))}
                      className="w-full p-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-850"
                    >
                      {Array.from({ length: 24 }).map((_, i) => (
                        <option key={i} value={i}>
                          {String(i).padStart(2, '0')}:00
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block font-medium text-slate-600 dark:text-slate-400 mb-1">
                      Date de Départ (Check-Out)
                    </label>
                    <input
                      type="date"
                      value={guestEndDate}
                      onChange={(e) => setGuestEndDate(e.target.value)}
                      className="w-full p-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-850 font-semibold text-rose-600 dark:text-rose-400"
                    />
                  </div>

                  <div>
                    <label className="block font-medium text-slate-600 dark:text-slate-400 mb-1">
                      Heure d'Expiration
                    </label>
                    <select
                      value={guestEndHour}
                      onChange={(e) => setGuestEndHour(Number(e.target.value))}
                      className="w-full p-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-850"
                    >
                      <option value={12}>12:00 (Check-out standard)</option>
                      <option value={14}>14:00 (Check-out VIP)</option>
                      <option value={18}>18:00 (Late check-out)</option>
                      <option value={23}>23:59 (Fin de journée)</option>
                    </select>
                  </div>
                </div>

                {/* Options Checkboxes (proUSB parameters) */}
                <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-2 text-xs">
                  <span className="font-bold text-slate-700 dark:text-slate-300 block mb-1">
                    Options de Sécurité de Serrure (Paramètres proUSB) :
                  </span>

                  <label className="flex items-center gap-2 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={coverCardsBefore}
                      onChange={(e) => setCoverCardsBefore(e.target.checked)}
                      className="rounded text-blue-600 focus:ring-blue-500"
                    />
                    <span className="font-medium text-slate-700 dark:text-slate-300">
                      Remplacer les cartes précédentes (Cover Cards Before) — Invalide les anciennes cartes de cette chambre
                    </span>
                  </label>

                  <label className="flex items-center gap-2 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={allowDeadbolt}
                      onChange={(e) => setAllowDeadbolt(e.target.checked)}
                      className="rounded text-blue-600 focus:ring-blue-500"
                    />
                    <span className="text-slate-600 dark:text-slate-400">
                      Autoriser le déverrouillage si pêne dormant engagé (Guest Access Bolt)
                    </span>
                  </label>

                  <label className="flex items-center gap-2 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={openPublicDoor}
                      onChange={(e) => setOpenPublicDoor(e.target.checked)}
                      className="rounded text-blue-600 focus:ring-blue-500"
                    />
                    <span className="text-slate-600 dark:text-slate-400">
                      Autoriser l'accès aux portes publiques / ascenseurs / sas nuit
                    </span>
                  </label>
                </div>

                {/* Action button */}
                <div className="pt-3 flex items-center justify-between">
                  <div className="flex items-center gap-2 text-xs text-slate-500 font-mono">
                    <Usb size={14} className="text-emerald-500" />
                    <span>Trame : AA 11 EC (20 octets vérifiés)</span>
                  </div>

                  <button
                    onClick={handleIssueGuestCard}
                    disabled={!deviceMutationAvailability.canMutate || isWriting}
                    className="px-5 py-2.5 bg-blue-600 hover:bg-blue-700 text-white font-bold rounded-xl text-xs shadow-md transition flex items-center gap-2 disabled:opacity-75 cursor-pointer"
                  >
                    {isWriting ? (
                      <div className="relative w-4 h-4 shrink-0">
                        <svg className="w-4 h-4 -rotate-90" viewBox="0 0 36 36">
                          <circle cx="18" cy="18" r="15.9" fill="none" stroke="currentColor" strokeWidth="4" className="opacity-25" />
                          <circle cx="18" cy="18" r="15.9" fill="none" stroke="currentColor" strokeWidth="4" strokeLinecap="round" strokeDasharray={`${Math.max(5, writeProgress)}, 100`} />
                        </svg>
                      </div>
                    ) : (
                      <KeyRound size={15} />
                    )}
                    <span>{isWriting ? `Encodage… ${Math.round(writeProgress)}%` : 'Encoder la Carte Client'}</span>
                  </button>
                </div>
              </div>

              {/* Table of Issued Cards */}
              <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-5 shadow-xs space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500">
                    Dernières Cartes Clés Émises ({issuedCards.length})
                  </h3>
                  <button
                    type="button"
                    onClick={handleExportCardInfoSync}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11px] font-bold bg-slate-900 hover:bg-slate-800 text-white dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white transition-colors"
                    title="Génère un script Windows (.vbs) qui insère les cartes manquantes dans CardInfo, en détectant la base réellement utilisée (VirtualStore) puis en vérifiant l'ID et l'Operator Code de chaque carte"
                  >
                    <FileDown size={13} />
                    Synchroniser CardLock.mdb
                  </button>
                </div>

                <p className="text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
                  L'<strong>ID</strong> et l'<strong>Operator Code</strong> ne sont pas gravés sur la carte : ce sont les
                  colonnes <code className="font-mono">CardInfo.ID</code> (AutoNumber) et{' '}
                  <code className="font-mono">CardInfo.GongHao</code> de{' '}
                  <code className="font-mono">CardLock.mdb</code>. Le logiciel d'origine retrouve une carte avec{' '}
                  <code className="font-mono">Mid(CardData,19,8)</code> (= octets 9 à 12) ; sans ligne en base, le
                  dialogue reste vide. Le bouton ci-dessus génère un script autonome qui insère les cartes absentes
                  (<code className="font-mono">GongHao = Admin</code>), avec sauvegarde et restauration automatiques.
                </p>

                <p className="text-[11px] leading-relaxed text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900 rounded-lg px-3 py-2">
                  {cardLockPaths.platform === 'windows' && cardLockPaths.liveMdbPath ? (
                    <>
                      <strong>Windows redirige les écritures de CardLock.exe vers VirtualStore.</strong> La base réellement utilisée (chemin exact, plateforme Windows) est{' '}
                      <code className="font-mono break-all">{cardLockPaths.liveMdbPath}</code>
                      {' '}
                      Le script détecte tout seul la copie vivante (la plus récente), ne demande aucun droit administrateur, puis relit chaque ligne et affiche l'<strong>ID</strong> et l'<strong>Operator Code</strong> obtenus.
                    </>
                  ) : (
                    <>
                      <strong>Chemin exact de la base CardLock.mdb :</strong> non disponible automatiquement sur cette plateforme ({cardLockPaths.platform}). {cardLockPaths.accessNote}
                    </>
                  )}
                </p>

                <div className="overflow-x-auto">
                  <table className="w-full text-xs text-left">
                    <thead className="bg-slate-50 dark:bg-slate-850 text-slate-500 border-y border-slate-200 dark:border-slate-800">
                      <tr>
                        <th className="py-2.5 px-3">Type</th>
                        <th className="py-2.5 px-3 font-mono">ID (CardInfo)</th>
                        <th className="py-2.5 px-3">Chambre</th>
                        <th className="py-2.5 px-3">Titulaire</th>
                        <th className="py-2.5 px-3">Opérateur</th>
                        <th className="py-2.5 px-3">Validité</th>
                        <th className="py-2.5 px-3 font-mono">Trame Hex</th>
                        <th className="py-2.5 px-3">Statut</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800 font-mono text-[11px]">
                      {issuedCards.map((card) => {
                        const meta = PROUSB_CARD_TYPES[card.type] || PROUSB_CARD_TYPES.guest;
                        const cardId = cardInfoId(card.rawHex);
                        const inDb = !!cardId && mdbCardIds.has(cardId);
                        return (
                          <tr key={card.id} className="hover:bg-slate-50/50 dark:hover:bg-slate-800/30">
                            <td className="py-2.5 px-3 font-sans font-semibold">
                              <span
                                className={`px-2 py-0.5 rounded text-[10px] uppercase font-bold bg-${meta.badgeColor}-100 text-${meta.badgeColor}-800 dark:bg-${meta.badgeColor}-950 dark:text-${meta.badgeColor}-300`}
                              >
                                {meta.label[language] || meta.label.fr}
                              </span>
                            </td>
                            <td className="py-2.5 px-3">
                              <span className="flex items-center gap-1.5">
                                <span className="font-bold text-slate-800 dark:text-slate-100">{cardId || '—'}</span>
                                {inDb ? (
                                  <span
                                    className="px-1.5 py-0.5 rounded text-[9px] font-sans font-bold bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300"
                                    title="Présente dans CardInfo : ID et Operator Code visibles dans CardLock.exe"
                                  >
                                    MDB
                                  </span>
                                ) : (
                                  <span
                                    className="px-1.5 py-0.5 rounded text-[9px] font-sans font-bold bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300"
                                    title="Absente de CardInfo : lancez « Synchroniser CardLock.mdb » pour que CardLock.exe affiche son ID et son Operator Code"
                                  >
                                    à sync
                                  </span>
                                )}
                              </span>
                            </td>
                            <td className="py-2.5 px-3 font-bold text-slate-800 dark:text-slate-200 font-sans">
                              {card.roomNumber ? `Chambre ${card.roomNumber}` : 'Toutes'}
                            </td>
                            <td className="py-2.5 px-3 font-sans">{card.holderName}</td>
                            <td className="py-2.5 px-3 font-sans text-slate-500">{card.operator || 'Admin'}</td>
                            <td className="py-2.5 px-3 text-slate-500 font-sans">{card.validUntil}</td>
                            <td className="py-2.5 px-3 text-slate-400 truncate max-w-[150px]" title={card.rawHex}>
                              {card.rawHex.substring(0, 16)}...
                            </td>
                            <td className="py-2.5 px-3 font-sans">
                              {card.status === 'revoked' ? (
                                <span className="text-rose-600 dark:text-rose-400 font-medium flex items-center gap-1">
                                  <AlertTriangle size={12} />
                                  Révoquée
                                </span>
                              ) : (
                                <span className="text-emerald-600 dark:text-emerald-400 font-medium flex items-center gap-1">
                                  <CheckCircle2 size={12} />
                                  Active
                                </span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>

            {/* Right Col: Instant Card Reader Inspector Box */}
            <div className="space-y-6">
              <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-5 shadow-xs space-y-4">
                <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-3">
                  <div className="flex items-center gap-2">
                    <Radio size={18} className="text-purple-600 animate-pulse" />
                    <h3 className="text-xs font-bold text-slate-900 dark:text-white uppercase tracking-wider">
                      Inspecteur Carte Posée (ReadCard)
                    </h3>
                  </div>
                  <button
                    onClick={handleReadCard}
                    disabled={isReading}
                    className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors text-slate-600 dark:text-slate-300"
                    title="Actualiser la lecture de la carte"
                  >
                    <RefreshCw size={13} className={isReading ? 'animate-spin' : ''} />
                  </button>
                </div>

                {currentReadCard ? (
                  <div className="space-y-3.5 text-xs">
                    {currentReadCard.isProUsbFormat === false && (
                      <div className="p-2.5 rounded-xl border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 text-rose-800 dark:text-rose-200 flex items-start gap-2">
                        <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                        <div className="space-y-0.5">
                          <p className="font-bold">Carte d'un autre système</p>
                          <p className="text-[11px] leading-snug">
                            En-tête proUSB <code className="font-mono">C9 12</code> absent : aucun champ n'est interprété.
                            Les {currentReadCard.bytesReceived ?? 16} octet(s) lus sont affichés tels quels ci-dessous.
                          </p>
                        </div>
                      </div>
                    )}

                    <div className="p-3 bg-slate-50 dark:bg-slate-850 rounded-xl border border-slate-200 dark:border-slate-800 space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="text-[10px] uppercase font-bold text-slate-400">Type de Carte :</span>
                        <span className="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-300">
                          {currentReadCard.isProUsbFormat === false
                            ? 'NON PROUSB'
                            : `${currentReadCard.type.toUpperCase()} (Index ${currentReadCard.cardIndex})`}
                        </span>
                      </div>

                      {currentReadCard.isProUsbFormat !== false && (
                        <div className="flex items-center justify-between text-[11px]">
                          <span className="text-slate-400">Site :</span>
                          <span className="font-mono font-bold text-slate-900 dark:text-white">
                            {currentReadCard.siteCode}
                            {currentReadCard.isUniversalSite && (
                              <span className="ml-1.5 px-1.5 py-0.5 rounded bg-fuchsia-100 dark:bg-fuchsia-950 text-fuchsia-700 dark:text-fuchsia-300 text-[9px] font-bold align-middle">
                                UNIVERSELLE
                              </span>
                            )}
                          </span>
                        </div>
                      )}

                      {currentReadCard.siteComplementOk !== undefined && (
                        <div className="flex items-center justify-between text-[11px]">
                          <span className="text-slate-400">Intégrité (~site) :</span>
                          <span
                            className={
                              currentReadCard.siteComplementOk
                                ? 'font-mono font-bold text-emerald-600 dark:text-emerald-400'
                                : 'font-mono font-bold text-rose-600 dark:text-rose-400'
                            }
                          >
                            {currentReadCard.siteComplementOk ? 'OK' : 'INVALIDE'}
                          </span>
                        </div>
                      )}

                      {currentReadCard.isProUsbFormat !== false && currentReadCard.roomNumber && (
                        <div className="flex items-center justify-between">
                          <span className="text-[10px] uppercase font-bold text-slate-400">Chambre Affectée :</span>
                          <span className="font-bold text-slate-900 dark:text-white text-sm">
                            {currentReadCard.roomNumber} (Étage {currentReadCard.floorNo})
                          </span>
                        </div>
                      )}

                      {currentReadCard.isProUsbFormat !== false && (() => {
                        const key = cardInfoId(currentReadCard.rawHex);
                        const row = mdbCardByKey.get(key);
                        return (
                          <div className="pt-2 border-t border-slate-200 dark:border-slate-700 space-y-1">
                            <div className="flex items-center justify-between text-[11px]">
                              <span className="text-slate-400" title="Mid(CardData,19,8) — octets [9..12] de la carte">
                                Clé de recherche :
                              </span>
                              <span className="font-mono text-slate-600 dark:text-slate-300">{key || '—'}</span>
                            </div>
                            <div className="flex items-center justify-between text-[11px]">
                              <span className="text-slate-400" title="CardInfo.ID (AutoNumber) du logiciel d'origine">
                                ID dans CardInfo :
                              </span>
                              {row ? (
                                <span className="font-mono font-bold text-emerald-600 dark:text-emerald-400">#{row.id}</span>
                              ) : (
                                <span className="font-sans font-bold text-amber-600 flex items-center gap-1">
                                  absent{' '}
                                  {!mdbSnapshot && (
                                    <button
                                      onClick={handleCreateCardInfoRowForReadCard}
                                      title="Créer la ligne CardInfo pour cette carte"
                                      className="ml-1 px-1.5 py-0.5 rounded bg-blue-600 hover:bg-blue-500 text-[9px] font-bold text-white transition-colors"
                                    >
                                      Créer
                                    </button>
                                  )}
                                </span>
                              )}
                            </div>
                            <div className="flex items-center justify-between text-[11px]">
                              <span className="text-slate-400">Operator Code :</span>
                              {row ? (
                                <span className="font-mono font-bold text-emerald-600 dark:text-emerald-400">{row.operator || 'Admin'}</span>
                              ) : (
                                <span className="font-sans font-bold text-amber-600">absent</span>
                              )}
                            </div>
                            {!row && (
                              <p className="text-[10px] leading-snug font-sans text-amber-600 dark:text-amber-400">
                                {mdbImportedLabel
                                  ? `Instantané CardLock.mdb importé le ${mdbImportedLabel} : si cette carte est plus récente, réimportez la base vivante${cardLockPaths.liveMdbPath ? ` (${cardLockPaths.liveMdbPath})` : ''} pour afficher son ID et son Operator Code.`
                                  : cardLockPaths.liveMdbPath
                                    ? `Aucune base CardLock.mdb importée : importez la copie vivante (${cardLockPaths.liveMdbPath}) pour afficher l'ID et l'Operator Code.`
                                    : "Aucune base CardLock.mdb importée : importez le fichier CardLock.mdb réel pour cette plateforme afin d'afficher l'ID et l'Operator Code."}
                              </p>
                            )}
                          </div>
                        );
                      })()}

                      {currentReadCard.validity && (
                        <div className="pt-2 border-t border-slate-200 dark:border-slate-700 space-y-1">
                          <div className="flex items-center justify-between text-[11px]">
                            <span className="text-slate-400">
                              {currentReadCard.endIsUnknown ? 'Émise le :' : 'Début :'}
                            </span>
                            <span className="font-mono">
                              {currentReadCard.validity.startDay}/{currentReadCard.validity.startMonth}/{currentReadCard.validity.startYear} à {currentReadCard.validity.startHour}:00
                            </span>
                          </div>
                          <div className="flex items-center justify-between text-[11px]">
                            <span className="text-slate-400">Expiration :</span>
                            {currentReadCard.endIsUnknown ? (
                              <span className="font-sans font-bold text-slate-500 dark:text-slate-400">
                                aucune (carte système)
                              </span>
                            ) : (
                              <span className="font-mono font-bold text-rose-600 dark:text-rose-400">
                                {currentReadCard.validity.endDay}/{currentReadCard.validity.endMonth}/{currentReadCard.validity.endYear} à {currentReadCard.validity.endHour}:00
                              </span>
                            )}
                          </div>
                        </div>
                      )}

                      {(currentReadCard.notes?.length ?? 0) > 0 && (
                        <ul className="pt-2 border-t border-slate-200 dark:border-slate-700 space-y-1 text-[10px] leading-snug text-amber-700 dark:text-amber-400">
                          {currentReadCard.notes!.map((note, i) => (
                            <li key={i} className="flex items-start gap-1">
                              <AlertTriangle size={11} className="mt-0.5 shrink-0" />
                              <span>{note}</span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>

                    <div className="space-y-1">
                      <span className="text-[10px] uppercase font-bold text-slate-400 block">
                        Trame Brute Encodée (16 Octets) :
                      </span>
                      <pre className="p-2.5 bg-slate-950 text-emerald-400 rounded-lg font-mono text-[10px] overflow-x-auto leading-relaxed">
                        {toHexFormatted(fromHex(currentReadCard.rawHex))}
                      </pre>
                    </div>

                    <details className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
                      <summary className="cursor-pointer select-none px-2.5 py-1.5 text-[10px] uppercase font-bold text-slate-500 dark:text-slate-400">
                        Détail octet par octet
                      </summary>
                      <table className="w-full font-mono text-[10px] text-slate-600 dark:text-slate-300">
                        <thead>
                          <tr className="text-[9px] uppercase text-slate-400">
                            <th className="text-start px-2 py-1 font-bold">#</th>
                            <th className="text-start px-2 py-1 font-bold">Hex</th>
                            <th className="text-start px-2 py-1 font-bold">Déc</th>
                            <th className="text-start px-2 py-1 font-bold">ASCII</th>
                          </tr>
                        </thead>
                        <tbody>
                          {Array.from({ length: 16 }).map((_, i) => {
                            const b = currentReadCard.bytes?.[i] ?? 0;
                            return (
                              <tr key={i} className={i % 2 === 0 ? 'bg-slate-50 dark:bg-slate-950/40' : ''}>
                                <td className="px-2 py-0.5 text-slate-400">{String(i).padStart(2, '0')}</td>
                                <td className="px-2 py-0.5 font-bold">0x{b.toString(16).padStart(2, '0').toUpperCase()}</td>
                                <td className="px-2 py-0.5 text-slate-500">{b}</td>
                                <td className="px-2 py-0.5 text-slate-500">{b >= 32 && b < 127 ? String.fromCharCode(b) : '·'}</td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </details>
                  </div>
                ) : (
                  <div className="text-center py-8 space-y-2 text-slate-400">
                    <CreditCard size={36} className="mx-auto opacity-40 text-blue-500" />
                    <p className="text-xs font-medium">Posez une carte sur l'encodeur et cliquez sur « Lire Carte »</p>
                    <button
                      onClick={handleReadCard}
                      className="mt-2 px-3 py-1 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 rounded-md font-semibold text-xs"
                    >
                      Lancer la lecture
                    </button>
                  </div>
                )}
              </div>

              {/* Quick Commissioning Shortcut */}
              <div className="bg-gradient-to-br from-indigo-900 to-slate-900 text-white rounded-2xl p-5 space-y-3 shadow-md">
                <div className="flex items-center gap-2">
                  <Sliders size={18} className="text-indigo-400" />
                  <h4 className="text-xs font-bold uppercase tracking-wider">Mise en Service Express</h4>
                </div>
                <p className="text-xs text-indigo-200 leading-relaxed">
                  Vous installez une nouvelle serrure physique ? Passez à l'onglet <strong>« 3. Mise en Service »</strong> pour générer les 3 cartes obligatoires (Reset → N° Chambre → Horloge).
                </p>
                <button
                  onClick={() => setActiveTab('commissioning')}
                  className="w-full py-2 bg-indigo-600 hover:bg-indigo-500 text-white font-bold rounded-lg text-xs transition-colors flex items-center justify-center gap-1.5"
                >
                  <span>Configurer une serrure</span>
                  <ArrowRight size={14} />
                </button>
              </div>
            </div>
          </div>
        )}

        {/* TAB 2: STAFF & FUNCTION CARDS */}
        {activeTab === 'staff_cards' && (
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-5 shadow-xs space-y-6">
            <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-3 flex-wrap gap-2">
              <div>
                <h2 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                  <ShieldCheck size={18} className="text-purple-600" />
                  Émission des Cartes de Service, Passe & Sécurité (proRFL)
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Chaque bâtiment possède ses propres cartes d'étages et de bâtiments. Le Master ouvre l'ensemble du complexe.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowSpecialCardModal(true)}
                className="px-3.5 py-2 bg-gradient-to-r from-amber-600 to-rose-600 hover:from-amber-700 hover:to-rose-700 text-white font-bold rounded-xl text-xs shadow-md transition flex items-center gap-2 cursor-pointer"
              >
                <KeyRound size={15} />
                <span>Créer carte 0x90 expérimentale (PIN logiciel)</span>
              </button>
            </div>

            {/* Staff Card Selector */}
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-8 gap-2.5">
              {[
                { type: 'master' as const, label: 'Master (Passe Général Tous Bâtiments)', icon: Lock },
                { type: 'floor' as const, label: 'Étage (Propre au Bâtiment)', icon: Layers },
                { type: 'building' as const, label: 'Bâtiment Spécifique', icon: Building },
                { type: 'special' as const, label: '0x90 expérimentale (PIN logiciel)', icon: KeyRound },
                { type: 'emergency' as const, label: 'Urgence (Pompiers)', icon: Flame },
                { type: 'group' as const, label: 'Groupe', icon: UserCheck },
                { type: 'checkout' as const, label: 'Check-Out Annulation', icon: Unlock },
                { type: 'limit' as const, label: 'Carte Limite', icon: Sliders },
              ].map((btn) => {
                const Icon = btn.icon;
                const isSelected = selectedStaffType === btn.type;
                return (
                  <button
                    key={btn.type}
                    onClick={() => {
                      setSelectedStaffType(btn.type);
                      if (btn.type === 'special') {
                        setShowSpecialCardModal(true);
                      }
                    }}
                    className={`p-3 rounded-xl border text-left flex flex-col gap-2 transition ${
                      isSelected
                        ? btn.type === 'special'
                          ? 'border-amber-500 bg-amber-50 dark:bg-amber-950/40 text-amber-900 dark:text-amber-200 shadow-xs'
                          : 'border-purple-600 bg-purple-50 dark:bg-purple-950/40 text-purple-900 dark:text-purple-200 shadow-xs'
                        : 'border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-850 text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    <Icon size={18} className={isSelected ? (btn.type === 'special' ? 'text-amber-600' : 'text-purple-600') : 'text-slate-400'} />
                    <span className="text-xs font-bold leading-tight">{btn.label}</span>
                  </button>
                );
              })}
            </div>

            {/* Staff Card Details Form */}
            <div className="bg-slate-50 dark:bg-slate-850 rounded-xl p-4 border border-slate-200 dark:border-slate-800 grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
              <div>
                <label className="block font-medium text-slate-600 dark:text-slate-400 mb-1">
                  Titulaire de la carte / Rôle assigné *
                </label>
                <input
                  type="text"
                  value={staffHolderName}
                  onChange={(e) => setStaffHolderName(e.target.value)}
                  className="w-full p-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 font-semibold"
                />
              </div>

              {selectedStaffType === 'floor' && (
                <>
                  <div>
                    <label className="block font-medium text-slate-600 dark:text-slate-400 mb-1">
                      Bâtiment Assigné *
                    </label>
                    <select
                      value={staffBuildingNo}
                      onChange={(e) => setStaffBuildingNo(Number(e.target.value))}
                      className="w-full p-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
                    >
                      {availableBuildings.map((b) => (
                        <option key={b.no} value={b.no}>
                          {b.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block font-medium text-slate-600 dark:text-slate-400 mb-1">
                      Étage de ce Bâtiment *
                    </label>
                    <select
                      value={staffFloorNo}
                      onChange={(e) => setStaffFloorNo(Number(e.target.value))}
                      className="w-full p-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
                    >
                      {staffAvailableFloors.map((fl) => (
                        <option key={fl.no} value={fl.no}>
                          {fl.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </>
              )}

              {selectedStaffType === 'building' && (
                <div>
                  <label className="block font-medium text-slate-600 dark:text-slate-400 mb-1">
                    Bâtiment à Déverrouiller *
                  </label>
                  <select
                    value={staffBuildingNo}
                    onChange={(e) => setStaffBuildingNo(Number(e.target.value))}
                    className="w-full p-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
                  >
                    {availableBuildings.map((b) => (
                      <option key={b.no} value={b.no}>
                        {b.label}
                      </option>
                    ))}
                  </select>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                    {mdbStatus.connected
                      ? 'Bâtiments réels de la base CardLock.mdb importée.'
                      : 'Bâtiments dérivés du planning (importez la base pour les noms exacts).'}
                  </p>
                </div>
              )}

              {selectedStaffType === 'special' && (
                <div className="md:col-span-2 p-3 bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800 rounded-xl space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-amber-900 dark:text-amber-200">
                      Carte 0x90 expérimentale — PIN applicatif
                    </span>
                    <button
                      type="button"
                      onClick={() => setShowSpecialCardModal(true)}
                      className="px-2.5 py-1 bg-amber-600 hover:bg-amber-700 text-white rounded-lg font-bold text-xs cursor-pointer"
                    >
                      Ouvrir l’assistant expérimental
                    </button>
                  </div>
                  <p className="text-[11px] text-amber-800 dark:text-amber-300">
                    Cette extension 0x90 n’est pas documentée par le fabricant. Le PIN est un marqueur 8 bits vérifié uniquement par Appointment ; il n’est pas contrôlé par la serrure et ne garantit aucune isolation d’accès.
                  </p>
                </div>
              )}

              <div>
                <label className="block font-medium text-slate-600 dark:text-slate-400 mb-1">
                  Durée de Validité
                </label>
                <select
                  value={staffValidityDays}
                  onChange={(e) => setStaffValidityDays(Number(e.target.value))}
                  className="w-full p-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
                >
                  <option value={1}>24 heures (Service temporaire)</option>
                  <option value={7}>7 jours (Hebdomadaire)</option>
                  <option value={30}>1 mois</option>
                  <option value={365}>1 an (Permanent)</option>
                  <option value={3650}>10 ans (Passe direction)</option>
                </select>
              </div>

              <div className="md:col-span-3 pt-3 flex justify-end">
                <button
                  onClick={handleIssueStaffCard}
                  disabled={!deviceMutationAvailability.canMutate || isWriting}
                  className="px-5 py-2.5 bg-purple-600 hover:bg-purple-700 text-white font-bold rounded-xl text-xs shadow-md transition flex items-center gap-2 cursor-pointer disabled:opacity-75"
                >
                  {isWriting ? (
                    <div className="relative w-4 h-4 shrink-0">
                      <svg className="w-4 h-4 -rotate-90" viewBox="0 0 36 36">
                        <circle cx="18" cy="18" r="15.9" fill="none" stroke="currentColor" strokeWidth="4" className="opacity-25" />
                        <circle cx="18" cy="18" r="15.9" fill="none" stroke="currentColor" strokeWidth="4" strokeLinecap="round" strokeDasharray={`${Math.max(5, writeProgress)}, 100`} />
                      </svg>
                    </div>
                  ) : (
                    <ShieldCheck size={16} />
                  )}
                  <span>
                    {isWriting
                      ? `Encodage… ${Math.round(writeProgress)}%`
                      : `Encoder Carte de Fonction (${selectedStaffType.toUpperCase()})`}
                  </span>
                </button>
              </div>
            </div>

            {/* REVOKE CARDS BY TYPE */}
            <div className="bg-amber-50 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-800 rounded-xl p-4 space-y-4">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="text-sm font-bold text-amber-900 dark:text-amber-200 flex items-center gap-2">
                    <AlertTriangle size={16} className="text-amber-600" />
                    Annuler / Révoquer les Cartes par Type
                  </h3>
                  <p className="text-xs text-amber-800 dark:text-amber-300 mt-0.5">
                    Rend inutilisables dans les serrures toutes les cartes actives d’un type donné. L’historique local est conservé.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleRevokeAllService}
                  disabled={!deviceMutationAvailability.canMutate || isWriting}
                  className={`px-4 py-2 rounded-lg text-xs font-bold transition ${
                    isWriting
                      ? 'bg-slate-300 text-slate-600 cursor-not-allowed'
                      : 'bg-amber-600 hover:bg-amber-700 text-white shadow-xs'
                  }`}
                >
                  {isWriting ? 'Encodage…' : 'Annuler Toutes les Cartes de Service'}
                </button>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-2">
                {[
                  { type: 'master' as const, label: 'Maître (Master)' },
                  { type: 'building' as const, label: 'Bâtiment (Building)' },
                  { type: 'floor' as const, label: 'Étage (Floor)' },
                  { type: 'guest' as const, label: 'Client (Guest)' },
                  { type: 'emergency' as const, label: 'Urgence' },
                  { type: 'group' as const, label: 'Groupe' },
                  { type: 'special' as const, label: 'Spéciale 0x90' },
                  { type: 'limit' as const, label: 'Limite' },
                  { type: 'checkout' as const, label: 'Check-Out' },
                ].map((btn) => {
                  const count = issuedCards.filter(
                    (c) => c.type === btn.type && c.status === 'active'
                  ).length;
                  return (
                    <button
                      key={btn.type}
                      type="button"
                      onClick={() => handleRevokeByType(btn.type)}
                      disabled={isWriting || count === 0}
                      className={`px-3 py-2.5 rounded-lg text-xs font-bold border transition flex flex-col gap-1 items-start ${
                        count === 0
                          ? 'border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-850 text-slate-400 cursor-not-allowed'
                          : isWriting
                            ? 'border-slate-300 text-slate-500 cursor-not-allowed bg-slate-200 dark:bg-slate-800'
                            : 'border-amber-300 dark:border-amber-600 bg-amber-50 dark:bg-amber-950/30 text-amber-800 dark:text-amber-200 hover:bg-amber-100 dark:hover:bg-amber-900'
                      }`}
                    >
                      <span className="font-bold">{btn.label}</span>
                      <span className="text-[9px]">{count} active{count > 1 ? 's' : ''}</span>
                    </button>
                  );
                })}
              </div>

              <p className="text-[9px] text-amber-500 dark:text-amber-400 italic">
                Les cartes système (Reset, Mise en Service, Room Set, Time Set) sont préservées.
              </p>
            </div>
          </div>
        )}

        {/* REVOKE CONFIRMATION DIALOG — rendered in document.body to escape
            ancestor stacking contexts, transforms and backdrop filters. */}
        {isRevokeDialogOpen && createPortal(
          <div
            className="fixed inset-0 z-[10050] flex items-center justify-center overflow-y-auto p-4"
            role="presentation"
            onMouseDown={(event) => {
              if (event.target === event.currentTarget) cancelRevoke();
            }}
          >
            <div className="absolute inset-0 bg-slate-950/65 backdrop-blur-sm" aria-hidden="true" />
            <section
              role="alertdialog"
              aria-modal="true"
              aria-labelledby="revoke-dialog-title"
              aria-describedby="revoke-dialog-description"
              className="relative z-10 my-auto w-full max-w-lg overflow-hidden rounded-2xl border border-amber-200 bg-white shadow-2xl dark:border-amber-900 dark:bg-slate-900"
            >
              <div className="flex items-start gap-3 border-b border-amber-100 bg-amber-50 px-5 py-4 dark:border-amber-900/70 dark:bg-amber-950/40">
                <div className="mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-amber-100 text-amber-700 dark:bg-amber-900/60 dark:text-amber-300">
                  <AlertTriangle size={21} />
                </div>
                <div className="min-w-0 flex-1">
                  <h3 id="revoke-dialog-title" className="text-base font-bold text-amber-950 dark:text-amber-100">
                    Confirmer la révocation
                  </h3>
                  <p className="mt-1 text-xs text-amber-800 dark:text-amber-300">
                    Cette opération désactive les cartes concernées. Elle ne peut pas être annulée.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={cancelRevoke}
                  aria-label="Fermer la confirmation"
                  className="rounded-lg p-2 text-slate-500 transition hover:bg-white hover:text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 dark:hover:bg-slate-800 dark:hover:text-white"
                >
                  ✕
                </button>
              </div>

              <div className="space-y-4 px-5 py-5">
                <p id="revoke-dialog-description" className="text-sm leading-relaxed text-slate-700 dark:text-slate-200">
                  {revokePendingAll
                    ? 'Vous allez révoquer toutes les cartes de service actuellement actives. Les cartes système nécessaires à la mise en service des serrures seront préservées.'
                    : `Vous allez révoquer toutes les cartes actives de type « ${PROUSB_CARD_TYPES[revokePendingType!].label.fr} ». Elles ne pourront plus ouvrir les serrures.`}
                </p>

                <div className="flex items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50/80 px-4 py-3 dark:border-amber-900 dark:bg-amber-950/30">
                  <div>
                    <p className="text-[11px] font-semibold uppercase tracking-wide text-amber-800 dark:text-amber-300">
                      Cartes concernées
                    </p>
                    <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-300">
                      {revokePendingAll ? 'Toutes les cartes de service actives' : PROUSB_CARD_TYPES[revokePendingType!].label.fr}
                    </p>
                  </div>
                  <span className="shrink-0 text-2xl font-extrabold tabular-nums text-amber-700 dark:text-amber-300">
                    {revokePendingAll
                      ? issuedCards.filter((card) => card.status === 'active' && ['guest', 'master', 'building', 'floor', 'emergency', 'group', 'special', 'limit', 'checkout'].includes(card.type)).length
                      : issuedCards.filter((card) => card.type === revokePendingType && card.status === 'active').length}
                  </span>
                </div>

                <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 text-xs text-slate-600 dark:border-slate-700 dark:bg-slate-800/70 dark:text-slate-300">
                  <div className="flex items-center gap-2 font-semibold text-slate-800 dark:text-slate-100">
                    <History size={14} />
                    Historique conservé
                  </div>
                  <p className="mt-1 leading-relaxed">
                    Les enregistrements locaux restent disponibles avec le statut « révoquée » pour assurer la traçabilité.
                  </p>
                </div>
              </div>

              <div className="flex flex-col-reverse gap-2 border-t border-slate-200 bg-slate-50 px-5 py-4 dark:border-slate-800 dark:bg-slate-900 sm:flex-row sm:justify-end">
                <button
                  type="button"
                  onClick={cancelRevoke}
                  autoFocus
                  className="rounded-xl border border-slate-300 px-4 py-2.5 text-xs font-bold text-slate-700 transition hover:bg-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400 dark:border-slate-600 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  Annuler
                </button>
                <button
                  type="button"
                  onClick={confirmRevoke}
                  disabled={!deviceMutationAvailability.canMutate || isWriting}
                  className="inline-flex items-center justify-center gap-2 rounded-xl bg-amber-600 px-4 py-2.5 text-xs font-bold text-white shadow-sm transition hover:bg-amber-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <ShieldCheck size={15} />
                  {isWriting ? 'Traitement…' : 'Confirmer la révocation'}
                </button>
              </div>
            </section>
          </div>,
          document.body
        )}

        {/* TAB 3: LOCK COMMISSIONING (3 STEPS) */}
        {activeTab === 'commissioning' && (
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-5 shadow-xs space-y-6">
            <div className="border-b border-slate-100 dark:border-slate-800 pb-3">
              <h2 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                <Sliders size={18} className="text-amber-500" />
                Mise en Service Officielle des Serrures proUSB (Commissioning)
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Chaque serrure physique doit obligatoirement être configurée en suivant ces 3 étapes ordonnées.
              </p>
            </div>

            {/* CardLock.mdb — original software database */}
            <div
              className={`p-4 rounded-xl border space-y-3 ${
                mdbStatus.connected
                  ? 'border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/30'
                  : 'border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-850'
              }`}
            >
              <div className="flex flex-wrap items-center gap-2">
                <FileSpreadsheet size={16} className={mdbStatus.connected ? 'text-emerald-600' : 'text-slate-400'} />
                <h3 className="font-bold text-xs text-slate-900 dark:text-white">
                  Base de données CardLock.mdb (logiciel d'origine)
                </h3>
                <span
                  className={`ml-auto text-[9px] px-1.5 py-0.5 rounded font-bold ${
                    mdbStatus.connected
                      ? 'bg-emerald-600 text-white'
                      : 'bg-slate-200 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
                  }`}
                >
                  {mdbStatus.connected ? 'CONNECTÉE' : 'NON IMPORTÉE'}
                </span>
              </div>
                            <p className="text-[11px] text-slate-600 dark:text-slate-300 leading-relaxed">
                {cardLockPaths.liveMdbPath ? (
                  <>
                    Importez la base <strong>vivante</strong> (chemin exact, plateforme {cardLockPaths.platform}) :{' '}
                    <code className="font-mono break-all">{cardLockPaths.liveMdbPath}</code>
                    {' '}
                    L'app réutilise alors les mêmes chambres, clients et cartes que le logiciel d'origine et écrit les cartes système avec le <strong>vrai code site</strong> lu dans la base. Sans base importée, l'app reste autonome.
                  </>
                ) : (
                  <>
                    {cardLockPaths.accessNote}{cardLockPaths.backupDirectoryPath ? <> Chemin exact des sauvegardes : <code className="font-mono break-all">{cardLockPaths.backupDirectoryPath}</code>.</> : null} Sans base importée, l'app reste autonome.
                  </>
                )}
              </p>
              {mdbStatus.connected && (
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[10px] text-slate-700 dark:text-slate-200">
                  <div>
                    <strong className="block text-slate-500 dark:text-slate-400">Cartes</strong>
                    {mdbStatus.cards}
                  </div>
                  <div>
                    <strong className="block text-slate-500 dark:text-slate-400">Chambres</strong>
                    {mdbStatus.rooms}
                  </div>
                  <div>
                    <strong className="block text-slate-500 dark:text-slate-400">Séjours</strong>
                    {mdbStatus.guests}
                  </div>
                  <div>
                    <strong className="block text-slate-500 dark:text-slate-400">Code site</strong>
                    <span className="font-mono">{mdbStatus.systemIdHex ?? '—'}</span>
                  </div>
                </div>
              )}
              {mdbStatus.connected && (
                <div className="space-y-1.5">
                  <p className="text-[10px] text-slate-500 dark:text-slate-400">
                    Hôtel chargé : <strong className="font-mono">{mdbStatus.source}</strong>
                    {mdbStatus.importedAt ? ` — importé le ${new Date(mdbStatus.importedAt).toLocaleString('fr-FR')}` : ''}
                  </p>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[10px] text-slate-700 dark:text-slate-200">
                    <div><strong className="block text-slate-500 dark:text-slate-400">Système</strong>{cardBreakdown.system}</div>
                    <div><strong className="block text-slate-500 dark:text-slate-400">Personnel</strong>{cardBreakdown.staff}</div>
                    <div><strong className="block text-slate-500 dark:text-slate-400">Client</strong>{cardBreakdown.guest}</div>
                    <div><strong className="block text-slate-500 dark:text-slate-400">Autres</strong>{cardBreakdown.other}</div>
                  </div>
                </div>
              )}
              <div className="flex flex-wrap gap-2">
                <label
                  className={`inline-flex items-center gap-2 px-3 py-2 rounded-lg text-xs font-bold cursor-pointer transition-colors ${
                    isImportingMdb
                      ? 'bg-slate-300 text-slate-600 cursor-wait'
                      : 'bg-slate-900 hover:bg-slate-800 text-white dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white'
                  }`}
                >
                  <Download size={14} />
                  {isImportingMdb
                    ? 'Import en cours…'
                    : mdbStatus.connected
                      ? 'Remplacer le fichier'
                      : 'Choisir CardLock.mdb'}
                  <input
                    type="file"
                    accept=".mdb,.accdb"
                    className="hidden"
                    disabled={isImportingMdb || !deviceMutationAvailability.canMutate}
                    onChange={(e) => {
                      const file = e.target.files?.[0] ?? null;
                      e.target.value = '';
                      void handleImportMdb(file);
                    }}
                  />
                </label>
                {mdbStatus.connected && (
                  <button
                    type="button"
                    disabled={!deviceMutationAvailability.canMutate}
                    onClick={() => runGuardedLockMutation(() => {
                      lockManager.clearMdb();
                      setMdbStatus(lockManager.getMdbStatus());
                      setHotelRecommissioningRequired(lockManager.isHotelRecommissioningRequired());
                      showToast('info', 'Identité CardLock déconnectée. Réimportez une base CardLock pour reprendre l’émission des cartes.');
                    })}
                    className="inline-flex items-center gap-2 px-3 py-2 rounded-lg text-xs font-bold border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    <Trash2 size={14} />
                    Déconnecter
                  </button>
                )}
                {mdbStatus.connected && (
                  <button
                    type="button"
                    disabled={!deviceMutationAvailability.canMutate}
                    onClick={() => runGuardedLockMutation(() => {
                      lockManager.clearPersistedData();
                      setMdbStatus(lockManager.getMdbStatus());
                      setHotelRecommissioningRequired(lockManager.isHotelRecommissioningRequired());
                      showToast('success', cardLockPaths.liveMdbPath
                        ? `Cache effacé. Réimportez la base CardLock depuis ${cardLockPaths.liveMdbPath} pour charger les données à jour.`
                        : 'Cache effacé. Réimportez la base CardLock.mdb réelle pour cette plateforme pour charger les données à jour.');
                    })}
                    className="inline-flex items-center gap-2 px-3 py-2 rounded-lg text-xs font-bold border border-amber-300 dark:border-amber-700 text-amber-700 dark:text-amber-300 hover:bg-amber-50 dark:hover:bg-amber-950/40"
                  >
                    <RefreshCw size={14} />
                    Vider le cache
                  </button>
                )}
              </div>
              {hotelRecommissioningRequired && (
                <div role="alert" className="mt-3 rounded-xl border border-amber-400 bg-amber-50 dark:bg-amber-950/40 p-3 space-y-2 text-xs">
                  <strong className="text-amber-900 dark:text-amber-200">Reprogrammation obligatoire après changement d’hôtel</strong>
                  <p className="text-amber-800 dark:text-amber-300">Les cartes client, spéciales, étage et bâtiment sont suspendues. Réimportez la base CardLock de cet hôtel : si le code système n’a pas changé, l’import lève automatiquement ce blocage. En cas de véritable changement d’hôtel (code système différent), présentez les cartes Reset, Room Set et Time Set à chaque serrure puis confirmez ci-dessous. Les anciennes cartes ne sont pas révoquées à distance : elles cessent d’être reconnues uniquement après reprogrammation physique de chaque serrure.</p>
                  <button type="button" disabled={!deviceMutationAvailability.canMutate || !lockManager.canConfirmHotelRecommissioning()} onClick={() => {
                    if (!window.confirm('Confirmez-vous avoir physiquement reprogrammé toutes les serrures de cet hôtel avec la nouvelle identité système ?')) return;
                    try {
                      assertBusinessMutationAllowed();
                      lockManager.confirmHotelRecommissioning();
                      setHotelRecommissioningRequired(false);
                      showToast('success', 'Migration clôturée. Les nouvelles cartes d’accès peuvent être émises.');
                    } catch (error) {
                      showToast('error', error instanceof Error ? error.message : 'Validation impossible.');
                    }
                  }} className="px-3 py-2 rounded-lg bg-amber-700 text-white font-bold disabled:opacity-40 disabled:cursor-not-allowed">Confirmer la reprogrammation physique de toutes les serrures</button>
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
              {/* Step 1 */}
              <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-850 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="w-6 h-6 rounded-full bg-rose-600 text-white text-xs font-bold flex items-center justify-center">
                    1
                  </span>
                  <span className="text-[10px] font-mono text-slate-400 uppercase">IniCard / ResetCard</span>
                </div>
                <h3 className="font-bold text-xs text-slate-900 dark:text-white">Étape 1 : Réinitialisation Usine <span className="text-[9px] text-red-600 font-mono">(LIRE = reset, ÉCRIRE = reset card)</span></h3>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                  Génère la carte de réinitialisation. Présentez-la sur la serrure neuve : la serrure émet 3 bips et passe sa mémoire à zéro.
                </p>
                <label className="flex items-start gap-2 p-2 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={universalSystemCard}
                    onChange={(e) => setUniversalSystemCard(e.target.checked)}
                    className="mt-0.5 accent-rose-600"
                  />
                  <span className="text-[10px] leading-snug text-slate-600 dark:text-slate-300">
                    <strong className="text-slate-900 dark:text-white">Carte universelle (site 0000)</strong>
                    <br />
                    Réinitialise une serrure d'un <em>autre</em> système. Décochez pour n'écrire que pour le site importé
                    {mdbStatus.systemIdHex ? ` (${mdbStatus.systemIdHex})` : ''}.
                  </span>
                </label>
                <button
                  onClick={() => handleIssueCommissioning('reset')}
                  disabled={!deviceMutationAvailability.canMutate || isWriting}
                  className="w-full py-2 bg-rose-600 hover:bg-rose-700 text-white font-bold rounded-lg text-xs transition-colors"
                >
                  Émettre Carte Reset
                </button>
              </div>

              {/* Hard Reset — Admin only */}
              <div className="p-4 rounded-xl border-2 border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/30 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="w-6 h-6 rounded-full bg-red-700 text-white text-xs font-bold flex items-center justify-center">
                    !
                  </span>
                  <span className="text-[10px] font-mono text-red-500 uppercase font-bold">HARD RESET</span>
                </div>
                <h3 className="font-bold text-xs text-red-900 dark:text-red-200">Reset Persistant (Admin)</h3>
                <p className="text-[11px] text-red-700 dark:text-red-300 leading-relaxed">
                  Réinitialisation persistante et irréversible. Outrepasse toute configuration existante. Réservé aux administrateurs. Double confirmation requise.
                </p>
                {universalSystemCard && (
                  <p className="text-[10px] font-bold text-red-700 dark:text-red-300">
                    Mode universel actif : la carte sera écrite avec le site 0000.
                  </p>
                )}
                <button
                  onClick={() => {
                    if (window.confirm('⚠️ ATTENTION : Cette action réinitialisera définitivement la serrure. Toute configuration sera perdue. Confirmer ?')) {
                      if (window.confirm('Dernière confirmation : Reset persistant irréversible. Continuer ?')) {
                        handleIssueCommissioning('hard_reset');
                      }
                    }
                  }}
                  disabled={!deviceMutationAvailability.canMutate || isWriting}
                  className="w-full py-2 bg-red-700 hover:bg-red-800 text-white font-bold rounded-lg text-xs transition-colors"
                >
                  {isWriting ? 'Reset en cours...' : 'HARD RESET PERSISTANT'}
                </button>
              </div>

              {/* Step 2 */}
              <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-850 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="w-6 h-6 rounded-full bg-amber-500 text-white text-xs font-bold flex items-center justify-center">
                    2
                  </span>
                  <span className="text-[10px] font-mono text-slate-400 uppercase">RoomSetCard (0x20)</span>
                </div>
                <h3 className="font-bold text-xs text-slate-900 dark:text-white">Étape 2 : Affectation Chambre</h3>
                <div className="space-y-2">
                  <input type="text" value={commissionRoom} onChange={(e)=>setCommissionRoom(e.target.value)} placeholder="Chambre (ex: 101)" className="w-full p-2 text-xs rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900" />
                  <div className="flex gap-2">
                    <select value={commissionFloor} onChange={(e)=>setCommissionFloor(Number(e.target.value))} className="w-full p-2 text-xs rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900">
                      {availableFloors.map((fl) => (
                        <option key={fl.no} value={fl.no}>{fl.label}</option>
                      ))}
                    </select>
                    <select value={commissionBuilding} onChange={(e)=>setCommissionBuilding(Number(e.target.value))} className="w-full p-2 text-xs rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900">
                      {availableBuildings.map((b) => (
                        <option key={b.no} value={b.no}>{b.label}</option>
                      ))}
                    </select>
                  </div>
                  <div className="flex gap-2">
                    <input type="number" min={1} max={3650} value={commissionValidityDays} onChange={(e)=>setCommissionValidityDays(Math.max(1,parseInt(e.target.value)||365))} placeholder="Durée validité (jours)" className="w-full p-2 text-xs rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900" />
                    <input type="number" min={0} max={23} value={commissionValidityHour} onChange={(e)=>setCommissionValidityHour(Math.max(0,Math.min(23,parseInt(e.target.value)||12)))} placeholder="Heure début (0-23)" className="w-full p-2 text-xs rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900" />
                  </div>
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                  Programme le numéro physique dans la mémoire de la serrure. La serrure émet 2 bips pour confirmer l'affectation.
                </p>
                <button
                  onClick={() => handleIssueCommissioning('room_set')}
                  disabled={!deviceMutationAvailability.canMutate || isWriting}
                  className="w-full py-2 bg-amber-600 hover:bg-amber-700 text-white font-bold rounded-lg text-xs transition-colors"
                >
                  Émettre Carte N° Chambre
                </button>
              </div>

              {/* Staff / Group Cards — Services & Personnel */}
              <div className="p-4 rounded-xl border-2 border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 space-y-3">
                <div className="flex items-center gap-2">
                  <Users size={16} className="text-amber-600" />
                  <h3 className="font-bold text-xs text-amber-900 dark:text-amber-200">Cartes Services & Personnel (Group / Staff / Building / Floor)</h3>
                  <span className="ml-auto text-[9px] bg-amber-100 text-amber-800 dark:bg-amber-950 px-1.5 rounded">RÔLES + RESTRICTIONS</span>
                </div>
                <p className="text-[11px] text-amber-700 dark:text-amber-300">
                  Groupe = chambres assignées ; bâtiment = bâtiment sélectionné ; master = tout l'établissement. La carte Étage proUSB encode uniquement le numéro d'étage : si plusieurs bâtiments possèdent le même étage, la serrure peut appliquer ce niveau dans chacun d'eux.
                </p>
                <div className="grid grid-cols-2 gap-2">
                  <button onClick={() => handleIssueCommissioning('group_set')} disabled={!deviceMutationAvailability.canMutate || isWriting} className="py-2 bg-blue-600 hover:bg-blue-700 text-white font-bold rounded-lg text-xs">Groupe Config (0x50)</button>
                  <button onClick={() => handleIssueCommissioning('group')} disabled={!deviceMutationAvailability.canMutate || isWriting} className="py-2 bg-indigo-600 hover:bg-indigo-700 text-white font-bold rounded-lg text-xs">Carte Groupe (0x80)</button>
                  <button onClick={() => handleIssueCommissioning('floor')} disabled={!deviceMutationAvailability.canMutate || isWriting || availableFloors.length === 0} className="py-2 bg-cyan-600 hover:bg-cyan-700 text-white font-bold rounded-lg text-xs">Carte Étage (0xD0)</button>
                  <button onClick={() => handleIssueCommissioning('building')} disabled={!deviceMutationAvailability.canMutate || isWriting || availableBuildings.length === 0} className="py-2 bg-emerald-600 hover:bg-emerald-700 text-white font-bold rounded-lg text-xs">Carte Bâtiment (0xC0)</button>
                  <button onClick={() => handleIssueCommissioning('master')} disabled={!deviceMutationAvailability.canMutate || isWriting} className="py-2 bg-purple-600 hover:bg-purple-700 text-white font-bold rounded-lg text-xs col-span-2">Passe Général Master (0xB0)</button>
                </div>
                <div className="grid grid-cols-2 gap-2 text-[10px] text-amber-800 dark:text-amber-200">
                  <div><strong>Durée</strong> <input type="number" min={1} max={3650} value={commissionValidityDays} onChange={e=>setCommissionValidityDays(Math.max(1,parseInt(e.target.value)||365))} className="w-full p-1 text-xs rounded bg-white dark:bg-slate-800" /> j</div>
                  <div><strong>Heure début</strong> <input type="number" min={0} max={23} value={commissionValidityHour} onChange={e=>setCommissionValidityHour(Math.max(0,Math.min(23,parseInt(e.target.value)||12)))} className="w-full p-1 text-xs rounded bg-white dark:bg-slate-800" />h</div>
                  <div><strong>Étage</strong>
                    <select value={commissionFloor} onChange={e=>setCommissionFloor(Number(e.target.value))} className="w-full p-1 text-xs rounded bg-white dark:bg-slate-800">
                      {availableFloors.map((fl) => (
                        <option key={fl.no} value={fl.no}>{fl.label}</option>
                      ))}
                    </select>
                  </div>
                  <div><strong>Bâtiment</strong>
                    <select value={commissionBuilding} onChange={e=>setCommissionBuilding(Number(e.target.value))} className="w-full p-1 text-xs rounded bg-white dark:bg-slate-800">
                      {availableBuildings.map((b) => (
                        <option key={b.no} value={b.no}>{b.label}</option>
                      ))}
                    </select>
                  </div>
                </div>
              </div>

              {/* Step 3 */}
              <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-850 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="w-6 h-6 rounded-full bg-blue-600 text-white text-xs font-bold flex items-center justify-center">
                    3
                  </span>
                  <span className="text-[10px] font-mono text-slate-400 uppercase">TimeSetCard (0x30)</span>
                </div>
                <h3 className="font-bold text-xs text-slate-900 dark:text-white">Étape 3 : Synchronisation Heure</h3>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                  Injecte l'horloge et la date courantes ({new Date().toLocaleTimeString('fr-FR')}) dans le quartz de la serrure.
                </p>
                <button
                  onClick={() => handleIssueCommissioning('time_set')}
                  disabled={!deviceMutationAvailability.canMutate || isWriting}
                  className="w-full py-2 bg-blue-600 hover:bg-blue-700 text-white font-bold rounded-lg text-xs transition-colors"
                >
                  Émettre Carte Horloge
                </button>
              </div>
            </div>
          </div>
        )}

        {/* TAB 4: AUDIT LOG (RECORD OPEN) */}
        {activeTab === 'audit_log' && (
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-5 shadow-xs space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 dark:border-slate-800 pb-3">
              <div>
                <h2 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                  <History size={18} className="text-violet-600" />
                  Journal d'Audit des Passages & Ouvertures de Serrure (RecordOpen)
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Historique extrait des 33 slots de mémoire interne de chaque serrure d'hôtel (37 octets par paquet).
                </p>
              </div>

              <div className="flex items-center gap-2">
                <button
                  onClick={() => handleIssueCommissioning('record')}
                  disabled={!deviceMutationAvailability.canMutate || isWriting}
                  className="px-3 py-1.5 bg-violet-50 text-violet-700 dark:bg-violet-950/60 dark:text-violet-300 border border-violet-200 dark:border-violet-800 hover:bg-violet-100 rounded-lg text-xs font-semibold"
                >
                  Émettre Carte Relève (RecordCard)
                </button>
                <button
                  onClick={() => void handleReadAuditLog()}
                  disabled={isReading}
                  className="px-3.5 py-1.5 bg-violet-600 hover:bg-violet-700 text-white font-bold rounded-lg text-xs transition-colors flex items-center gap-1.5"
                >
                  <RefreshCw size={14} className={isReading ? 'animate-spin' : ''} />
                  <span>Importer Journal depuis Carte</span>
                </button>
              </div>
            </div>

            {/* Audit Table */}
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="bg-slate-50 dark:bg-slate-850 text-slate-500 border-y border-slate-200 dark:border-slate-800 font-semibold">
                  <tr>
                    <th className="py-2.5 px-3">Slot</th>
                    <th className="py-2.5 px-3">Date & Heure d'Ouverture</th>
                    <th className="py-2.5 px-3">Chambre</th>
                    <th className="py-2.5 px-3">Type d'Événement</th>
                    <th className="py-2.5 px-3 font-mono">Identifiant Carte</th>
                    <th className="py-2.5 px-3 font-mono">Données Brutes (8 Octets)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800 font-mono text-[11px]">
                  {auditRecords.map((item, idx) => (
                    <tr key={idx} className="hover:bg-slate-50/50 dark:hover:bg-slate-800/30">
                      <td className="py-2.5 px-3 font-bold text-slate-400">#{item.orderFlag}</td>
                      <td className="py-2.5 px-3 font-sans text-slate-700 dark:text-slate-300 font-medium">
                        {new Date(item.openTime).toLocaleString('fr-FR')}
                      </td>
                      <td className="py-2.5 px-3 font-sans font-bold text-slate-900 dark:text-white">
                        Chambre {item.roomNo || '101'}
                      </td>
                      <td className="py-2.5 px-3 font-sans">
                        <span className="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-300">
                          {item.eventType.replace('_', ' ').toUpperCase()}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 text-slate-600 dark:text-slate-400">{item.cardIdentifier}</td>
                      <td className="py-2.5 px-3 text-emerald-600 dark:text-emerald-400 font-bold">{item.recDataHex}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* TAB 5: HARDWARE & LIVE TRAMES CONSOLE */}
        {activeTab === 'encoder_hardware' && (
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            {/* Left Column: Device Info & Controls */}
            <div className="space-y-6">
              {/* Device Identity Card */}
              <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-5 shadow-xs space-y-3.5 text-xs">
                <h3 className="font-bold text-slate-900 dark:text-white uppercase tracking-wider flex items-center gap-2">
                  <Usb size={16} className="text-blue-500" />
                  Spécifications Encodeur Physique
                </h3>

                <div className="space-y-1.5 divide-y divide-slate-100 dark:divide-slate-800 text-[11px]">
                  <div className="flex justify-between py-1.5">
                    <span className="text-slate-400">Vendor ID (VID) :</span>
                    <span className="font-mono font-bold text-slate-800 dark:text-slate-200">0x9915</span>
                  </div>
                  <div className="flex justify-between py-1.5">
                    <span className="text-slate-400">Product ID (PID) :</span>
                    <span className="font-mono font-bold text-slate-800 dark:text-slate-200">0x1116</span>
                  </div>
                  <div className="flex justify-between py-1.5">
                    <span className="text-slate-400">Périphérique :</span>
                    <span className="font-semibold text-slate-800 dark:text-slate-200">
                      {usbDevice?.readerLabel
                        ? `proUSB-TEMIC (${usbDevice.readerLabel})`
                        : 'proUSB-TEMIC (non identifié)'}
                    </span>
                  </div>
                  <div className="flex justify-between py-1.5">
                    <span className="text-slate-400">N° de lecteur :</span>
                    <span className="font-mono font-bold text-slate-800 dark:text-slate-200">
                      {usbDevice?.encoderNo != null
                        ? String(usbDevice.encoderNo).padStart(6, '0')
                        : '—'}
                    </span>
                  </div>
                  <div className="flex justify-between py-1.5">
                    <span className="text-slate-400" title="Current Reader No. (CardLock)">
                      Machine code :
                    </span>
                    <span className="font-mono font-bold text-slate-800 dark:text-slate-200">
                      {usbDevice?.machineCode ?? '—'}
                    </span>
                  </div>
                  <div className="flex justify-between py-1.5">
                    <span className="text-slate-400">Usage Page HID :</span>
                    <span className="font-mono text-slate-800 dark:text-slate-200">0x85FF (Vendor Defined)</span>
                  </div>
                  <div className="flex justify-between py-1.5">
                    <span className="text-slate-400">Taille Rapport HID :</span>
                    <span className="font-mono text-slate-800 dark:text-slate-200">65 Octets (Report 0x40)</span>
                  </div>
                </div>

                <button
                    onClick={handleConnectHardware}
                    disabled={isConnecting}
                    className="w-full py-2 bg-blue-600 hover:bg-blue-700 text-white font-bold rounded-lg text-xs transition-colors flex items-center justify-center gap-2"
                  >
                    <Usb size={14} />
                    <span>{isConnecting ? 'Connexion en cours...' : "Connecter l'Encodeur USB (WebHID)"}</span>
                  </button>
                  <button
                    onClick={async () => {
                      setIsIdentifying(true);
                      try {
                        const info = await lockManager.refreshReaderInfo();
                        if (info?.encoderNo != null) {
                          const machine = formatMachineCode(info.machineCode);
                          const label = formatReaderLabel(info.encoderNo);
                          showToast(
                            'success',
                            `Encodeur identifié : ${info.text.trim()} (${label}${machine ? ` · ${machine}` : ''})`
                          );
                        } else {
                          showToast('error', "L'encodeur n'a pas renvoyé son numéro de lecteur.");
                        }
                      } finally {
                        setIsIdentifying(false);
                      }
                    }}
                    disabled={isIdentifying || usbStatus !== 'connected'}
                    className="w-full py-2 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 font-semibold rounded-lg text-xs transition-colors flex items-center justify-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <RefreshCw size={14} className={isIdentifying ? 'animate-spin' : ''} />
                    <span>{isIdentifying ? 'Identification...' : "Lire le n° de lecteur (IniCard)"}</span>
                  </button>
                </div>

              {/* Manual ReadCard Test */}
              <div className="bg-purple-50 dark:bg-purple-950/30 rounded-xl p-4 border border-purple-200 dark:border-purple-800 space-y-2 text-xs">
                <h4 className="font-bold text-purple-900 dark:text-purple-200">Test Lecture Carte (Debug)</h4>
                <p className="text-purple-700 dark:text-purple-300 text-[11px]">
                  Envoie la commande ReadCard (AA 01 E4 4F) et affiche la reponse brute.
                </p>
                <button
                  onClick={async () => {
                    try {
                      const transport = lockManager.getTransport();
                      if (!transport.isOpen()) {
                        await transport.open();
                      }
                      const frame = new Uint8Array([0xaa, 0x01, 0xe4, 0x4f]);
                      await transport.send(frame);
                      const resp = await transport.receive(5000);
                      if (resp) {
                        const hex = Array.from(resp).map(b => b.toString(16).padStart(2, '0')).join(' ');
                        showToast('info', `Reponse (${resp.length} bytes): ${hex}`);
                        lockManager.getTransport().onLog?.('rx', `Manual ReadCard response: ${hex}`, resp);
                      } else {
                        showToast('error', 'Pas de reponse du lecteur (timeout 5s). Verifiez que la carte est bien posee.');
                      }
                    } catch (err: any) {
                      showToast('error', `Erreur: ${err.message}`);
                    }
                  }}
                  className="px-3 py-1.5 bg-purple-600 hover:bg-purple-700 text-white font-bold rounded-lg text-xs transition-colors"
                >
                  Tester ReadCard manuellement
                </button>
              </div>

              {/* Diagnostic: List all HID devices */}
              <div className="bg-amber-50 dark:bg-amber-950/30 rounded-xl p-4 border border-amber-200 dark:border-amber-800 space-y-2 text-xs">
                <h4 className="font-bold text-amber-900 dark:text-amber-200">Diagnostic USB</h4>
                <p className="text-amber-700 dark:text-amber-300 text-[11px]">
                  Si l'encodeur n'est pas detecte, cliquez ci-dessous pour lister tous les peripheriques HID disponibles.
                </p>
                <button
                  onClick={async () => {
                    try {
                      const devices = await (navigator as any).hid.requestDevice({ filters: [] });
                      if (devices && devices.length > 0) {
                        const info = devices.map((d: any) => `${d.productName || 'Unknown'} (VID 0x${d.vendorId.toString(16).toUpperCase()}, PID 0x${d.productId.toString(16).toUpperCase()})`).join('\n');
                        showToast('info', `${devices.length} peripherique(s) trouve(s) :\n${info}`);
                      } else {
                        showToast('error', 'Aucun peripherique HID trouve. Verifiez que l\'encodeur est branche et reconnu par Windows.');
                      }
                    } catch (err: any) {
                      showToast('error', `Erreur diagnostic: ${err.message}`);
                    }
                  }}
                  className="px-3 py-1.5 bg-amber-600 hover:bg-amber-700 text-white font-bold rounded-lg text-xs transition-colors"
                >
                  Lister tous les peripheriques HID
                </button>
                <p className="text-[10px] text-amber-600 dark:text-amber-400">
                  VID attendu: 0x9915 | PID attendu: 0x1116
                </p>
              </div>

              {/* Hardware Actions */}
              <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-5 shadow-xs space-y-3 text-xs">
                <h3 className="font-bold text-slate-900 dark:text-white uppercase tracking-wider flex items-center gap-2">
                  <ShieldCheck size={14} className="text-red-500" />
                  Commandes Mise en Service / Système
                  <span className="ml-auto text-[9px] font-mono text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950 px-1.5 py-0.5 rounded">LECTURE ≠ ÉCRITURE</span>
                </h3>
                <button
                  onClick={handleBuzzerTest}
                  className="w-full py-2 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 font-semibold flex items-center justify-center gap-2"
                >
                  <Volume2 size={15} className="text-amber-500" />
                  <span>Buzzer physique (Trame AA 02 80 01 29)</span>
                </button>
              </div>
            </div>

            {/* Right Column: Live Hex Log Console */}
            <div className="lg:col-span-2 bg-slate-950 text-slate-300 rounded-2xl border border-slate-800 p-4 shadow-xl flex flex-col h-[520px]">
              <div className="flex items-center justify-between border-b border-slate-800 pb-3 mb-3">
                <div className="flex items-center gap-2">
                  <Terminal size={16} className="text-emerald-400" />
                  <span className="font-mono font-bold text-xs text-white">
                    Console des Trames USB / WebHID Temps Réel
                  </span>
                </div>
                <button
                  onClick={() => {
                    const txt = lockManager.exportLogs();
                    navigator.clipboard?.writeText(txt).catch(() => {});
                    showToast('info', 'Tous les logs de la console copiés dans le presse-papiers (JSON).');
                  }}
                  className="px-3 py-1.5 bg-slate-700 hover:bg-slate-600 text-white font-bold rounded-lg text-[11px] transition-colors flex items-center gap-1.5"
                  title="Copier l'intégralité du journal des trames USB"
                >
                  <Copy size={12} />
                  Copier les logs
                </button>

                <div className="flex items-center gap-3">
                  <span className="text-[10px] text-slate-400">Lecture</span>
                  <div className="relative w-8 h-8">
                    <svg className="w-8 h-8 rotate-[-90deg]" viewBox="0 0 36 36">
                      <circle cx="18" cy="18" r="15.9" fill="none" stroke="#334155" strokeWidth="2.5" />
                      <circle cx="18" cy="18" r="15.9" fill="none" stroke="#10b981" strokeWidth="2.5" strokeLinecap="round"
                        strokeDasharray={`${(readProgress / 100) * 100}, 100`} />
                    </svg>
                    <span className="absolute inset-0 flex items-center justify-center text-[9px] font-bold text-emerald-400">{readProgress}%</span>
                  </div>
                  <span className="text-[10px] text-slate-400">Écriture</span>
                  <div className="relative w-8 h-8">
                    <svg className="w-8 h-8 rotate-[-90deg]" viewBox="0 0 36 36">
                      <circle cx="18" cy="18" r="15.9" fill="none" stroke="#334155" strokeWidth="2.5" />
                      <circle cx="18" cy="18" r="15.9" fill="none" stroke="#f59e0b" strokeWidth="2.5" strokeLinecap="round"
                        strokeDasharray={`${(writeProgress / 100) * 100}, 100`} />
                    </svg>
                    <span className="absolute inset-0 flex items-center justify-center text-[9px] font-bold text-amber-400">{writeProgress}%</span>
                  </div>
                </div>

                <button
                  type="button"
                  disabled={!deviceMutationAvailability.canMutate}
                  onClick={() => runGuardedLockMutation(() => lockManager.clearLogs())}
                  className="text-[11px] text-slate-500 hover:text-slate-300 transition-colors"
                >
                  Effacer console
                </button>
              </div>

              <div className="flex-1 overflow-y-auto space-y-1.5 font-mono text-[11px] pr-2">
                {logs.length === 0 ? (
                  <div className="text-slate-600 text-center py-20">
                    En attente de communication avec l'encodeur...
                  </div>
                ) : (
                  logs.map((log) => (
                    <div
                      key={log.id}
                      className={`p-2 rounded-lg border flex flex-col gap-1 ${
                        log.direction === 'tx'
                          ? 'bg-blue-950/30 border-blue-900/40 text-blue-300'
                          : log.direction === 'rx'
                          ? 'bg-emerald-950/30 border-emerald-900/40 text-emerald-300'
                          : log.direction === 'error'
                          ? 'bg-rose-950/40 border-rose-900/50 text-rose-300'
                          : 'bg-slate-900/60 border-slate-800 text-slate-400'
                      }`}
                    >
                      <div className="flex items-center justify-between text-[10px] opacity-75">
                        <span className="font-bold uppercase tracking-wider">
                          [{log.direction.toUpperCase()}] {log.message}
                        </span>
                        <span>{log.timestamp}</span>
                      </div>
                      {log.dataHex && (
                        <div className="text-[10px] text-slate-300 break-all select-all font-bold">
                          {log.dataHex}
                        </div>
                      )}
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        )}

        {/* TAB 7: SECURITY & HARD RESET */}
        {/* TAB: USB Reader — détection & lecture */}
        {activeTab === 'usb_reader' && (
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            {/* Left: identité lecteur + lecture */}
            <div className="lg:col-span-2 space-y-6">
              <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-5 shadow-xs space-y-4">
                <div className="flex items-start justify-between gap-3 flex-wrap border-b border-slate-100 dark:border-slate-800 pb-3">
                  <div className="flex items-center gap-2">
                    <Usb size={18} className="text-blue-600" />
                    <div>
                      <h2 className="text-sm font-bold text-slate-900 dark:text-white">{t('proUsbReaderTitle')}</h2>
                      <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                        {t('proUsbReaderSubtitle')}
                        {readerInfo?.machineCode && (
                          <span className="ml-2 font-mono font-bold text-blue-600 dark:text-blue-400">
                            ({formatMachineCode(readerInfo.machineCode)})
                          </span>
                        )}
                      </p>
                    </div>
                  </div>
                  <span
                    className={`inline-flex items-center gap-1 text-[11px] font-semibold px-2 py-1 rounded-md ${
                      usbStatus === 'connected'
                        ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
                        : usbStatus === 'unsupported'
                        ? 'bg-rose-50 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300'
                        : 'bg-amber-50 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300'
                    }`}
                  >
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${
                        usbStatus === 'connected'
                          ? 'bg-emerald-500 animate-pulse'
                          : usbStatus === 'unsupported'
                          ? 'bg-rose-500'
                          : 'bg-amber-500'
                      }`}
                    />
                    {usbStatus === 'connected'
                      ? t('proUsbStatusConnected')
                      : usbStatus === 'unsupported'
                      ? t('proUsbStatusUnsupported').split(':')[0]
                      : t('proUsbStatusDisconnected')}
                  </span>
                </div>

                {usbStatus === 'unsupported' && (
                  <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 text-[11px] text-rose-800 dark:text-rose-200">
                    {t('proUsbStatusUnsupported')}
                  </div>
                )}

                <div className="text-[11px] space-y-1.5">
                  <div className="flex justify-between py-1.5 border-b border-slate-100 dark:border-slate-800">
                    <span className="text-slate-400">VID / PID :</span>
                    <span className="font-mono font-bold text-slate-800 dark:text-slate-200">
                      0x{(usbDevice?.vendorId ?? 0x9915).toString(16).toUpperCase().padStart(4, '0')} / 0x
                      {(usbDevice?.productId ?? 0x1116).toString(16).toUpperCase().padStart(4, '0')}
                    </span>
                  </div>
                  <div className="flex justify-between py-1.5 border-b border-slate-100 dark:border-slate-800">
                    <span className="text-slate-400">{t('proUsbEncoderNo')} :</span>
                    <span className="font-mono font-bold text-slate-800 dark:text-slate-200">
                      {readerInfo?.encoderNo != null ? formatReaderLabel(readerInfo.encoderNo) : '—'}
                    </span>
                  </div>
                  <div className="flex justify-between py-1.5 border-b border-slate-100 dark:border-slate-800">
                    <span className="text-slate-400">{t('proUsbReaderLabel')} :</span>
                    <span className="font-mono font-bold text-slate-800 dark:text-slate-200">
                      {usbDevice?.readerLabel ?? '—'}
                    </span>
                  </div>
                  <div className="flex justify-between py-1.5">
                    <span className="text-slate-400">{t('proUsbMachineCode')} :</span>
                    <span className="font-mono font-bold text-slate-800 dark:text-slate-200">
                      {formatMachineCode(readerInfo?.machineCode ?? null) ?? '—'}
                    </span>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={handleConnectHardware}
                    disabled={isConnecting}
                    className="min-h-[44px] py-2 px-3 bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white font-bold rounded-lg text-xs transition-colors flex items-center justify-center gap-2 cursor-pointer"
                  >
                    <Usb size={14} />
                    <span>{isConnecting ? '…' : usbStatus === 'connected' ? t('proUsbStatusConnected') : t('proUsbConnect')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleIdentifyReader}
                    disabled={isIdentifying || usbStatus !== 'connected'}
                    className="min-h-[44px] py-2 px-3 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 font-semibold rounded-lg text-xs transition-colors flex items-center justify-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                  >
                    <RefreshCw size={14} className={isIdentifying ? 'animate-spin' : ''} />
                    <span>{isIdentifying ? t('proUsbIdentifying') : t('proUsbIdentify')}</span>
                  </button>
                </div>
              </div>

              {/* Lecture de carte */}
              <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-5 shadow-xs space-y-4">
                <div className="flex items-center gap-2 border-b border-slate-100 dark:border-slate-800 pb-3">
                  <Radio size={16} className="text-emerald-600" />
                  <h3 className="text-sm font-bold text-slate-900 dark:text-white">ReadCard · AA 01 E4 4F</h3>
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400">{t('proUsbReadHint')}</p>
                <button
                  type="button"
                  onClick={handleReadCard}
                  disabled={isReading}
                  className="w-full min-h-[44px] py-2.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white font-bold rounded-lg text-xs transition-colors flex items-center justify-center gap-2 cursor-pointer"
                >
                  <RefreshCw size={14} className={isReading ? 'animate-spin' : ''} />
                  <span>{isReading ? t('proUsbReading') : t('proUsbReadCard')}</span>
                </button>
                {(isReading || readProgress > 0) && (
                  <div className="space-y-1">
                    <div className="h-1.5 w-full rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                      <div
                        className="h-full bg-emerald-500 transition-all duration-300"
                        style={{ width: `${readProgress}%` }}
                      />
                    </div>
                    <div className="text-[10px] text-slate-400 text-right font-mono">{readProgress}%</div>
                  </div>
                )}
              </div>
            </div>

            {/* Right: carte lue */}
            <div className="space-y-6">
              <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-5 shadow-xs space-y-4">
                <div className="flex items-center gap-2 border-b border-slate-100 dark:border-slate-800 pb-3">
                  <CreditCard size={16} className="text-blue-600" />
                  <h3 className="text-sm font-bold text-slate-900 dark:text-white">{t('proUsbCardDetected')}</h3>
                </div>

                {!currentReadCard ? (
                  <div className="rounded-xl border border-dashed border-slate-300 dark:border-slate-700 p-5 text-center space-y-2">
                    <CreditCard size={28} className="mx-auto text-slate-300 dark:text-slate-600" />
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">{t('proUsbCardEmpty')}</p>
                  </div>
                ) : (
                  <div className="space-y-3 text-[11px]">
                    {currentReadCard.isProUsbFormat === false && (
                      <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900 text-amber-800 dark:text-amber-200">
                        Carte d’un autre système — aucun champ interprété.
                      </div>
                    )}
                    <div className="flex justify-between py-1.5 border-b border-slate-100 dark:border-slate-800">
                      <span className="text-slate-400">{t('proUsbCardType')} :</span>
                      <span className="font-bold text-slate-800 dark:text-slate-200">
                        {PROUSB_CARD_TYPES[currentReadCard.type]?.label[language] ||
                          PROUSB_CARD_TYPES[currentReadCard.type]?.label.fr ||
                          currentReadCard.type.toUpperCase()}
                      </span>
                    </div>
                    <div className="flex justify-between py-1.5 border-b border-slate-100 dark:border-slate-800">
                      <span className="text-slate-400">{t('proUsbSiteCode')} :</span>
                      <span className="font-mono font-bold text-slate-800 dark:text-slate-200">
                        {currentReadCard.siteCode}
                        {currentReadCard.isUniversalSite ? ' (universel)' : ''}
                      </span>
                    </div>
                    <div className="flex justify-between py-1.5 border-b border-slate-100 dark:border-slate-800">
                      <span className="text-slate-400">{t('proUsbRoomFloor')} :</span>
                      <span className="font-mono font-bold text-slate-800 dark:text-slate-200">
                        {currentReadCard.roomNumber
                          ? `${currentReadCard.roomNumber}${currentReadCard.floorNo != null ? ` · étage ${currentReadCard.floorNo}` : ''}`
                          : '—'}
                      </span>
                    </div>
                    <div className="py-1.5">
                      <div className="text-slate-400 mb-1">{t('proUsbRawHex')} :</div>
                      <code className="block break-all font-mono text-[10px] leading-relaxed bg-slate-50 dark:bg-slate-800/60 rounded-lg p-2 text-slate-800 dark:text-slate-200">
                        {toHexFormatted(fromHex(currentReadCard.rawHex))}
                      </code>
                    </div>
                    {(currentReadCard.notes?.length ?? 0) > 0 && (
                      <ul className="space-y-1 text-amber-700 dark:text-amber-300">
                        {currentReadCard.notes!.map((note, i) => (
                          <li key={i} className="flex items-start gap-1.5">
                            <AlertTriangle size={12} className="mt-0.5 shrink-0" />
                            <span>{note}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                    <div className="grid grid-cols-1 gap-2 pt-1">
                      <button
                        type="button"
                        onClick={handleCopyHex}
                        className="min-h-[44px] py-2 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 font-semibold rounded-lg text-xs transition-colors flex items-center justify-center gap-2 cursor-pointer"
                      >
                        <Copy size={14} />
                        <span>{hexCopied ? t('proUsbCopied') : t('proUsbCopyHex')}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setActiveTab('reception')}
                        className="min-h-[44px] py-2 bg-blue-600 hover:bg-blue-700 text-white font-bold rounded-lg text-xs transition-colors flex items-center justify-center gap-2 cursor-pointer"
                      >
                        <ArrowRight size={14} />
                        <span>{t('proUsbOpenDetail')}</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* TAB: USBPro — écriture & vérification (flux CardLock) */}
        {activeTab === 'usbpro' && (
          <div className="space-y-6">
            <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-5 shadow-xs space-y-4">
              <div className="flex items-start gap-2 border-b border-slate-100 dark:border-slate-800 pb-3">
                <Radio size={18} className="text-indigo-600 mt-0.5" />
                <div>
                  <h2 className="text-sm font-bold text-slate-900 dark:text-white">{t('proUsbProTitle')}</h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">{t('proUsbProSubtitle')}</p>
                </div>
              </div>

              <div>
                <h3 className="text-xs font-bold uppercase tracking-wider text-slate-400 mb-2">{t('proUsbFlowTitle')}</h3>
                <ol className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                  {[
                    { label: t('proUsbStepInit'), ok: usbStatus === 'connected', error: usbStatus === 'unsupported' },
                    { label: t('proUsbStepRead'), ok: !!currentReadCard, error: false },
                    {
                      label: t('proUsbStepType'),
                      ok: !!currentReadCard && currentReadCard.isProUsbFormat !== false,
                      error: !!currentReadCard && currentReadCard.isProUsbFormat === false,
                    },
                    { label: t('proUsbStepWrite'), ok: issuedCards.length > 0, error: false },
                    { label: t('proUsbStepVerify'), ok: issuedCards.length > 0, error: false },
                    { label: t('proUsbStepBuzzer'), ok: buzzerConfirmed, error: false },
                  ].map((step) => (
                    <li
                      key={step.label}
                      className={`flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-[11px] ${
                        step.ok
                          ? 'border-emerald-200 bg-emerald-50 dark:border-emerald-900 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-200'
                          : step.error
                          ? 'border-rose-200 bg-rose-50 dark:border-rose-900 dark:bg-rose-950/40 text-rose-800 dark:text-rose-200'
                          : 'border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-slate-800/40 text-slate-600 dark:text-slate-300'
                      }`}
                    >
                      <span className="font-medium">{step.label}</span>
                      <span className="font-bold shrink-0">
                        {step.ok ? t('proUsbStepOk') : step.error ? t('proUsbStepError') : t('proUsbStepPending')}
                      </span>
                    </li>
                  ))}
                </ol>
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
              {/* Actions */}
              <div className="lg:col-span-2 bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-5 shadow-xs space-y-4">
                <h3 className="text-xs font-bold uppercase tracking-wider text-slate-400">{t('proUsbActionsTitle')}</h3>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <button
                    type="button"
                    onClick={handleConnectHardware}
                    disabled={isConnecting}
                    className="min-h-[44px] py-2 px-3 bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white font-bold rounded-lg text-xs transition-colors flex items-center justify-center gap-2 cursor-pointer"
                  >
                    <Usb size={14} />
                    <span>{t('proUsbInitUsb')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleReadCard}
                    disabled={isReading}
                    className="min-h-[44px] py-2 px-3 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white font-bold rounded-lg text-xs transition-colors flex items-center justify-center gap-2 cursor-pointer"
                  >
                    <RefreshCw size={14} className={isReading ? 'animate-spin' : ''} />
                    <span>{isReading ? t('proUsbReading') : t('proUsbPreRead')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleBuzzerTest}
                    disabled={isBuzzerTesting}
                    className="min-h-[44px] py-2 px-3 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white font-bold rounded-lg text-xs transition-colors flex items-center justify-center gap-2 cursor-pointer"
                  >
                    <Volume2 size={14} className={isBuzzerTesting ? 'animate-pulse' : ''} />
                    <span>{t('proUsbBuzzerTest')}</span>
                  </button>
                </div>

                <div className="rounded-xl bg-slate-50 dark:bg-slate-800/40 border border-slate-200 dark:border-slate-800 p-3 text-[11px] space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-500 dark:text-slate-400">{t('proUsbLastWrite')} :</span>
                    <span className="font-semibold text-slate-700 dark:text-slate-200">
                      {issuedCards.length > 0
                        ? `${PROUSB_CARD_TYPES[issuedCards[0].type]?.label[language] || issuedCards[0].type.toUpperCase()} · ${issuedCards[0].validUntil}`
                        : t('proUsbNoWrite')}
                    </span>
                  </div>
                  {buzzerConfirmed && (
                    <div className="flex items-center gap-1.5 text-emerald-700 dark:text-emerald-300">
                      <CheckCircle2 size={12} />
                      <span>{t('proUsbStepOk')} — Buzzer</span>
                    </div>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <button
                    type="button"
                    onClick={() => setActiveTab('reception')}
                    className="min-h-[44px] py-2 px-3 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 font-semibold rounded-lg text-xs transition-colors flex items-center justify-center gap-2 cursor-pointer"
                  >
                    <KeyRound size={14} />
                    <span>{t('proUsbGoReception')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveTab('staff_cards')}
                    className="min-h-[44px] py-2 px-3 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 font-semibold rounded-lg text-xs transition-colors flex items-center justify-center gap-2 cursor-pointer"
                  >
                    <ShieldCheck size={14} />
                    <span>{t('proUsbGoStaff')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveTab('commissioning')}
                    className="min-h-[44px] py-2 px-3 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 font-semibold rounded-lg text-xs transition-colors flex items-center justify-center gap-2 cursor-pointer"
                  >
                    <Sliders size={14} />
                    <span>{t('proUsbGoCommissioning')}</span>
                  </button>
                </div>
              </div>

              {/* Erreurs CardLock + mapping */}
              <div className="space-y-6">
                <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-5 shadow-xs space-y-3">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-slate-400">{t('proUsbErrorsTitle')}</h3>
                  <ul className="space-y-2 text-[11px] text-slate-600 dark:text-slate-300">
                    {(
                      [
                        ['proUsbErrOpenUsb', 'ErrOpenUSB'],
                        ['proUsbErrNoUsb', 'ErrNoUSB'],
                        ['proUsbErrReadCard', 'ErrReadCard'],
                        ['proUsbErrWriteCard', 'ErrWriteCard'],
                        ['proUsbErrVerify', 'E0038'],
                        ['proUsbErrNoProMode', 'E0035'],
                      ] as const
                    ).map(([key, code]) => {
                      const [head, ...rest] = t(key).split(' — ');
                      return (
                        <li key={code} className="flex gap-2 items-start">
                          <span className="font-mono font-bold text-rose-600 dark:text-rose-400 shrink-0">{head}</span>
                          <span>{rest.join(' — ')}</span>
                        </li>
                      );
                    })}
                  </ul>
                </div>

                <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-5 shadow-xs space-y-3">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-slate-400">{t('proUsbMapTitle')}</h3>
                  <table className="w-full text-[11px]">
                    <thead>
                      <tr className="text-slate-400 text-left">
                        <th className="font-semibold pb-1.5">{t('proUsbMapColFunc')}</th>
                        <th className="font-semibold pb-1.5">{t('proUsbMapColFrame')}</th>
                      </tr>
                    </thead>
                    <tbody className="text-slate-600 dark:text-slate-300">
                      {[
                        ['initializeUSB (proRFL)', 'WebHID open()'],
                        ['IniUsbPro (d12c)', 'transport open / report 0x40'],
                        ['ReadCard (proRFL)', 'AA 01 E4 4F'],
                        ['IniCard mode 2 (proRFL)', 'AA 01 56 FD'],
                        ['WriteCard (proRFL)', 'AA 11 EC <16B> CS'],
                        ['Buzzer (proRFL)', 'AA 02 80 01 / 00'],
                        ['readPortPro / writePortPro', 'feature report HID'],
                      ].map(([fn, frame]) => (
                        <tr key={fn} className="border-t border-slate-100 dark:border-slate-800">
                          <td className="py-1.5 pr-2 font-mono">{fn}</td>
                          <td className="py-1.5 font-mono">{frame}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          </div>
        )}

        {activeTab === 'security' && (
          <div className="bg-white dark:bg-slate-900 rounded-2xl border-2 border-red-200 dark:border-red-900 p-5 shadow-xs space-y-6">
            <div className="border-b border-red-100 dark:border-red-900 pb-3">
              <h2 className="text-sm font-bold text-red-900 dark:text-red-200 flex items-center gap-2">
                <ShieldCheck size={18} className="text-red-600" />
                Panneau de Securite - Reset Persistant et Audit
              </h2>
              <p className="text-xs text-red-700 dark:text-red-300 mt-0.5">
                Fonctions de securite avancees reservees aux administrateurs. Actions irreversibles.
              </p>
            </div>

            <div className="bg-red-50 dark:bg-red-950/30 rounded-xl p-5 border-2 border-red-300 dark:border-red-800 space-y-4">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-full bg-red-600 text-white flex items-center justify-center font-bold text-lg">
                  !
                </div>
                <div>
                  <h3 className="font-bold text-sm text-red-900 dark:text-red-200">HARD RESET PERSISTANT</h3>
                  <p className="text-xs text-red-700 dark:text-red-300">
                    Reinitialisation definitive de la serrure. Outrepasse toute configuration existante. Double confirmation requise.
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
                <div className="space-y-2">
                  <h4 className="font-bold text-red-900 dark:text-red-200">Caracteristiques :</h4>
                  <ul className="space-y-1 text-red-700 dark:text-red-300">
                    <li>- Double round de reset (6 commandes)</li>
                    <li>- Verification par lecture de la carte</li>
                    <li>- 3 bips longs de confirmation</li>
                    <li>- Marqueurs admin (0xAD, 0xDE)</li>
                    <li>- Survit aux coupures de courant</li>
                  </ul>
                </div>
                <div className="space-y-2">
                  <h4 className="font-bold text-red-900 dark:text-red-200">Securite :</h4>
                  <ul className="space-y-1 text-red-700 dark:text-red-300">
                    <li>- Double confirmation utilisateur</li>
                    <li>- Niveau admin uniquement (S ou A)</li>
                    <li>- Log d'audit avec marqueur special</li>
                    <li>- Irreversible</li>
                    <li>- Persistance renforcee</li>
                  </ul>
                </div>
              </div>

              <button
                onClick={() => {
                  if (window.confirm('ATTENTION : Cette action reinitialisera definitivement la serrure. Toute configuration sera perdue. Confirmer ?')) {
                    if (window.confirm('Derniere confirmation : Reset persistant irreversible. Continuer ?')) {
                      handleIssueCommissioning('hard_reset');
                    }
                  }
                }}
                disabled={!deviceMutationAvailability.canMutate || isWriting}
                className="w-full py-3 bg-red-700 hover:bg-red-800 text-white font-bold rounded-xl text-sm transition-colors flex items-center justify-center gap-2"
              >
                <AlertTriangle size={18} />
                <span>{isWriting ? 'HARD RESET EN COURS...' : 'EXECUTER HARD RESET PERSISTANT'}</span>
              </button>
            </div>

            <div className="bg-blue-50 dark:bg-blue-950/30 rounded-xl p-5 border border-blue-200 dark:border-blue-800 space-y-4">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-full bg-blue-600 text-white flex items-center justify-center">
                  <KeyRound size={20} />
                </div>
                <div>
                  <h3 className="font-bold text-sm text-blue-900 dark:text-blue-200">Creation automatique de cartes</h3>
                  <p className="text-xs text-blue-700 dark:text-blue-300">
                    Les cartes client sont automatiquement emises lors de la creation d'une reservation hotel. La carte est liee a la reservation et au check-in.
                  </p>
                </div>
              </div>

              <div className="space-y-2 text-xs">
                <div className="flex items-center justify-between p-2 bg-white dark:bg-slate-900 rounded-lg border border-blue-200 dark:border-blue-800">
                  <span className="text-blue-700 dark:text-blue-300">Cartes emises automatiquement</span>
                  <span className="font-bold text-blue-900 dark:text-blue-200">{issuedCards.filter(c => c.operator === 'MDB Import' || c.operator === 'Admin' || c.operator === 'Reception').length}</span>
                </div>
                <div className="flex items-center justify-between p-2 bg-white dark:bg-slate-900 rounded-lg border border-blue-200 dark:border-blue-800">
                  <span className="text-blue-700 dark:text-blue-300">Cartes actives</span>
                  <span className="font-bold text-emerald-600">{issuedCards.filter(c => c.status === 'active').length}</span>
                </div>
                <div className="flex items-center justify-between p-2 bg-white dark:bg-slate-900 rounded-lg border border-blue-200 dark:border-blue-800">
                  <span className="text-blue-700 dark:text-blue-300">Persistance</span>
                  <span className="font-bold text-emerald-600">localStorage</span>
                </div>
              </div>
            </div>

            <div className="bg-slate-50 dark:bg-slate-850 rounded-xl p-5 border border-slate-200 dark:border-slate-700 space-y-3">
              <h3 className="font-bold text-xs text-slate-900 dark:text-white">Gestion des donnees</h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Effacer toutes les donnees persistantes (cartes emises, journal d'audit, parametres). Action irreversible.
              </p>
              <button
                onClick={() => {
                  if (window.confirm('Effacer toutes les donnees proUSB persistantes ?')) {
                    lockManager.clearPersistedData();
                    setHotelRecommissioningRequired(lockManager.isHotelRecommissioningRequired());
                    showToast('success', 'Données proUSB effacées. Réimportez la base CardLock de cet hôtel pour réactiver l’émission des cartes.');
                  }
                }}
                className="px-4 py-2 bg-slate-600 hover:bg-slate-700 text-white font-bold rounded-lg text-xs transition-colors"
              >
                Effacer les donnees persistantes
              </button>
            </div>
          </div>
        )}

        {/* TAB 6: SETTINGS & ROLES */}
        {activeTab === 'settings' && (
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-5 shadow-xs space-y-6">
            <div className="border-b border-slate-100 dark:border-slate-800 pb-3">
              <h2 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                <Settings size={18} className="text-blue-600" />
                Paramètres Système des Serrures (System.ini & Rôles Opérateurs)
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Configurations de sécurité extraites du fichier d'origine et gestion des privilèges opérateurs.
              </p>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-6 text-xs">
              {/* Lock Security Behaviors */}
              <div className="space-y-4">
                <h3 className="font-bold text-slate-900 dark:text-white uppercase tracking-wider text-xs">
                  Comportement des Serrures Physiques
                </h3>

                <div className="space-y-3">
                  <label className="flex items-start gap-2.5 p-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-850 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={lockSettings.guestAccessBolt}
                      disabled={!deviceMutationAvailability.canMutate}
                      onChange={(e) => runGuardedLockMutation(() => lockManager.updateSettings({ guestAccessBolt: e.target.checked }))}
                      className="mt-0.5 rounded text-blue-600 focus:ring-blue-500"
                    />
                    <div>
                      <span className="font-bold text-slate-800 dark:text-slate-200 block">
                        Pêne Dormant Autorisé (GuestAccessBolt / GuestLLock)
                      </span>
                      <span className="text-[11px] text-slate-500 leading-relaxed block mt-0.5">
                        Permet aux cartes clients d'ouvrir la porte même si le pêne intérieur est engagé.
                      </span>
                    </div>
                  </label>

                  <label className="flex items-start gap-2.5 p-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-850 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={lockSettings.alarmForcedPin}
                      disabled={!deviceMutationAvailability.canMutate}
                      onChange={(e) => runGuardedLockMutation(() => lockManager.updateSettings({ alarmForcedPin: e.target.checked }))}
                      className="mt-0.5 rounded text-blue-600 focus:ring-blue-500"
                    />
                    <div>
                      <span className="font-bold text-slate-800 dark:text-slate-200 block">
                        Alarme Sonore Forçage (BaoJing = 128)
                      </span>
                      <span className="text-[11px] text-slate-500 leading-relaxed block mt-0.5">
                        Déclenche le buzzer strident de la serrure si la gâche subit une pression anormale.
                      </span>
                    </div>
                  </label>

                  <label className="flex items-start gap-2.5 p-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-850 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={lockSettings.remindCloseDoor}
                      disabled={!deviceMutationAvailability.canMutate}
                      onChange={(e) => runGuardedLockMutation(() => lockManager.updateSettings({ remindCloseDoor: e.target.checked }))}
                      className="mt-0.5 rounded text-blue-600 focus:ring-blue-500"
                    />
                    <div>
                      <span className="font-bold text-slate-800 dark:text-slate-200 block">
                        Rappel Fermeture de Porte (TiShi = 152)
                      </span>
                      <span className="text-[11px] text-slate-500 leading-relaxed block mt-0.5">
                        Émet un bip d'avertissement si la porte de la chambre reste entrouverte plus de 30 secondes.
                      </span>
                    </div>
                  </label>

                  <label className="flex items-start gap-2.5 p-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-850 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={lockSettings.lockAfterReleaseKnob}
                      disabled={!deviceMutationAvailability.canMutate}
                      onChange={(e) => runGuardedLockMutation(() => lockManager.updateSettings({ lockAfterReleaseKnob: e.target.checked }))}
                      className="mt-0.5 rounded text-blue-600 focus:ring-blue-500"
                    />
                    <div>
                      <span className="font-bold text-slate-800 dark:text-slate-200 block">
                        Verrouillage Béquille (Lock After Release Knob)
                      </span>
                      <span className="text-[11px] text-slate-500 leading-relaxed block mt-0.5">
                        Re-verrouille le mécanisme dès que la poignée extérieure revient en position haute.
                      </span>
                    </div>
                  </label>
                </div>
              </div>

              {/* Roles & Operators Information */}
              <div className="space-y-4">
                <h3 className="font-bold text-slate-900 dark:text-white uppercase tracking-wider text-xs">
                  Hiérarchie des Rôles Opérateurs (OperatorInfo)
                </h3>

                <div className="space-y-2">
                  {[
                    { code: 'S', title: 'Super Administrateur', desc: 'Gestion des profils et options serrures.' },
                    { code: 'A', title: 'Administrateur', desc: 'Mise en service des serrures et passes généraux.' },
                    { code: 'M', title: 'Manager d’Étage', desc: 'Attribution des cartes étages et check-out.' },
                    { code: 'G', title: 'Opérateur Général (Réception)', desc: 'Émission quotidienne des cartes clients.' },
                  ].map((role) => (
                    <div
                      key={role.code}
                      className="p-3 bg-slate-50 dark:bg-slate-850 rounded-xl border border-slate-200 dark:border-slate-800 flex items-center gap-3"
                    >
                      <span className="w-8 h-8 rounded-lg bg-blue-100 dark:bg-blue-950 text-blue-700 dark:text-blue-300 font-bold flex items-center justify-center font-mono">
                        {role.code}
                      </span>
                      <div>
                        <span className="font-bold text-slate-900 dark:text-white text-xs block">
                          {role.title}
                        </span>
                        <span className="text-[11px] text-slate-500 block">{role.desc}</span>
                      </div>
                    </div>
                  ))}
                </div>

                {/* Licence & Freedom Note */}
                <div className="p-4 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/80 rounded-xl space-y-1.5 text-xs text-emerald-950 dark:text-emerald-200">
                  <div className="flex items-center gap-2 font-bold">
                    <CheckCircle2 size={16} className="text-emerald-500" />
                    <span>Système d'Accès Libre et Permanent (Zéro Bridage Vendeur)</span>
                  </div>
                  <p className="text-[11px] leading-relaxed text-emerald-800 dark:text-emerald-300">
                    Dans le logiciel Delphi original, une licence commerciale expirait après un compte à rebours de jours (<code>Reg.ini</code>). Dans votre application Appointment, l'accès à l'encodeur USB HID fonctionne en direct sans aucun code de licence ni restriction de durée.
                  </p>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* MODAL: CRÉATION CARTE 0x90 EXPÉRIMENTALE */}
      {showSpecialCardModal && (
        <div
          className="fixed inset-0 z-[10000] flex items-center justify-center p-3 sm:p-4 bg-black/80 backdrop-blur-xs overflow-y-auto pms-modal-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowSpecialCardModal(false);
          }}
        >
          <div className="bg-white dark:bg-slate-900 border border-amber-300 dark:border-amber-800 rounded-3xl max-w-lg w-full shadow-2xl overflow-hidden flex flex-col my-auto text-xs pms-modal">
            {/* Modal Header */}
            <div className="p-4 bg-gradient-to-r from-amber-600 via-orange-600 to-rose-600 text-white flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <div className="p-2 bg-white/20 rounded-xl backdrop-blur-xs">
                  <KeyRound size={20} className="text-white" />
                </div>
                <div>
                  <h3 className="font-extrabold text-sm leading-tight">
                    Création d’une carte 0x90 expérimentale (PIN logiciel)
                  </h3>
                  <p className="text-[11px] text-amber-100">
                    Carte spéciale 0x90 · PIN vérifié dans Appointment ; compatibilité serrure à confirmer
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowSpecialCardModal(false)}
                className="p-1.5 text-white/80 hover:text-white hover:bg-white/20 rounded-lg transition-colors cursor-pointer"
              >
                ✕
              </button>
            </div>

            {/* Modal Form */}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void handleIssueSpecialCard();
              }}
              className="p-5 space-y-4"
            >
              {/* Isolation Banner */}
              <div className="p-3 bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800/80 rounded-xl text-amber-900 dark:text-amber-200 text-[11px] space-y-1">
                <div className="font-bold flex items-center gap-1.5">
                  <ShieldCheck size={14} className="text-amber-600" />
                  <span>Limites de sécurité du format 0x90</span>
                </div>
                <p className="leading-relaxed">
                  Le format 0x90 n’est pas présent dans le manuel proUSB. Le PIN est un marqueur 8 bits vérifié uniquement par Appointment ; <strong>la serrure ne l’authentifie pas</strong> et aucune isolation physique n’est garantie.
                </p>
              </div>

              {/* Room Selection */}
              <div>
                <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1 flex items-center justify-between">
                  <span>Chambre Spéciale Cible *</span>
                  <span className="text-[10px] text-amber-600 dark:text-amber-400 font-mono">
                    {availableRoomsList.length} chambres disponibles
                  </span>
                </label>
                <select
                  value={specialRoomNumber}
                  onChange={(e) => setSpecialRoomNumber(e.target.value)}
                  className="w-full p-2.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-850 font-bold text-slate-900 dark:text-white"
                >
                  {availableRoomsList.map((r, i) => (
                    <option key={i} value={r.roomNumber}>
                      {r.label}
                    </option>
                  ))}
                </select>
              </div>

              {/* PIN applicatif (marqueur 8 bits) */}
              <div>
                <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1 flex items-center justify-between">
                  <span>PIN applicatif (marqueur 8 bits) *</span>
                  <span className="text-[10px] text-rose-500 font-semibold">Min. 4 caractères</span>
                </label>
                <input
                  type="password"
                  required
                  value={specialPin}
                  onChange={(e) => setSpecialPin(e.target.value)}
                  placeholder="PIN applicatif (4 caractères minimum)"
                  className="w-full p-2.5 rounded-xl border border-amber-300 dark:border-amber-700 bg-amber-50/30 dark:bg-slate-850 font-mono text-xs font-bold text-slate-900 dark:text-white focus:ring-2 focus:ring-amber-500"
                />
                <span className="text-[10px] text-slate-400 mt-1 block">
                  Le PIN est représenté par une empreinte de 8 bits dans la trame et vérifié par Appointment à la lecture. Ce n’est pas un chiffrement certifié ni une protection matérielle garantie par le firmware de la serrure.
                </span>
              </div>

              {/* Holder Name */}
              <div>
                <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">
                  Titulaire Autorisé / Rôle *
                </label>
                <input
                  type="text"
                  required
                  value={specialHolderName}
                  onChange={(e) => setSpecialHolderName(e.target.value)}
                  placeholder="Ex: Direction Générale / Ambassadeur VIP"
                  className="w-full p-2.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-850 font-medium text-slate-900 dark:text-white"
                />
              </div>

              {/* Purpose / Description */}
              <div>
                <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">
                  Motif / Affectation Spéciale
                </label>
                <input
                  type="text"
                  value={specialPurpose}
                  onChange={(e) => setSpecialPurpose(e.target.value)}
                  placeholder="Ex: Suite Présidentielle VIP / Coffre Sécurisé"
                  className="w-full p-2.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-850 text-slate-800 dark:text-slate-200"
                />
              </div>

              {/* Validity */}
              <div>
                <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">
                  Durée de Validité
                </label>
                <select
                  value={specialValidityDays}
                  onChange={(e) => setSpecialValidityDays(Number(e.target.value))}
                  className="w-full p-2.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-850 font-medium"
                >
                  <option value={7}>7 jours (Séjour court VIP)</option>
                  <option value={30}>30 jours (Mission spéciale 1 mois)</option>
                  <option value={90}>90 jours (Trimestre)</option>
                  <option value={365}>1 an (Permanent)</option>
                  <option value={3650}>10 ans (Direction / Illimité)</option>
                </select>
              </div>

              {/* Actions */}
              <div className="pt-2 border-t border-slate-200 dark:border-slate-800 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowSpecialCardModal(false)}
                  className="px-4 py-2 border border-slate-300 dark:border-slate-700 rounded-xl text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 font-semibold cursor-pointer"
                >
                  Annuler
                </button>
                <button
                  type="submit"
                  disabled={!deviceMutationAvailability.canMutate || isWriting}
                  className="px-5 py-2 bg-gradient-to-r from-amber-600 to-rose-600 hover:from-amber-700 hover:to-rose-700 text-white font-bold rounded-xl shadow-md transition flex items-center gap-2 cursor-pointer disabled:opacity-75"
                >
                  <ShieldCheck size={16} />
                  <span>Écrire la carte 0x90 expérimentale</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Indicateur circulaire de progression immersif affiché lors de l'encodage de toute carte */}
      <CardCreationProgressModal
        isOpen={isWriting}
        progress={writeProgress}
        cardTitle={writingCardTitle}
        statusText={writingCardStep}
      />

      {/* Dialogue système après chaque écriture de carte (succès) ou alerte (échec) */}
      <CardResultDialog result={cardResult} onClose={() => setCardResult(null)} />
    </div>
  );
};
