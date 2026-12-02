/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 * 
 * EstablishmentSetupModal
 * Fenêtre de configuration & onboarding de l'hôtel / établissement touristique.
 * - S'ouvre à la 1ère ouverture de l'application si l'établissement n'est pas encore personnalisé
 * - Accessible et rééditable à tout moment (TopBar, Facturation, Paramètres)
 * - Coordonnées, Type, Logo (Upload image ou Préréglages vectoriels), NIF/RC/RIB pour les Factures et Devis
 */

import React, { useState, useRef, useMemo } from 'react';
import {
  Building2,
  Upload,
  Star,
  MapPin,
  Phone,
  Mail,
  Globe,
  FileSpreadsheet,
  Landmark,
  CheckCircle2,
  Sparkles,
  X,
  Image as ImageIcon,
  Check,
  CreditCard,
  ShieldCheck,
  ArrowRight,
  Layers,
  Plus,
  Database,
  History,
  Cloud,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { getTranslation } from '../i18n/translations';
import { CloudConfigPanel } from './CloudConfigPanel';
import {
  EstablishmentProfile,
  EstablishmentType,
  DEFAULT_ESTABLISHMENT_PROFILE,
} from '../types/establishment';
import { PRESET_HOTEL_LOGOS } from '../utils/establishmentDefaults';
import { playSuccessFeedback, playClickFeedback } from '../utils/audioFeedback';
import { lockManager } from '../locks/lockManager';
import { mdbSnapshotToPlanning } from '../locks/database/mdbImport';
import { canListDirectory, pickMdbBackupDirectory, listMdbBackups, type MdbBackupFile } from '../locks/database/mdbBackups';
import { getCardLockMdbPaths } from '../locks/database/mdbPaths';
import { initialResourceGroups } from '../data/mockData';

const DEMO_RESOURCE_GROUP_IDS = new Set(initialResourceGroups.map((group) => group.id));

interface EstablishmentSetupModalProps {
  isOpen: boolean;
  onClose: () => void;
  isFirstLaunch?: boolean;
}

export const EstablishmentSetupModal: React.FC<EstablishmentSetupModalProps> = ({
  isOpen,
  onClose,
  isFirstLaunch = false,
}) => {
  const {
    establishmentProfile,
    setEstablishmentProfile,
    language,
    currency,
    setCurrency,
    resourceGroups,
    setResourceGroups,
    setBookings,
    setSelectedEstablishmentId,
    setHasOnboarded,
    activeWorkspaceId,
    selectedEstablishmentId,
    assertBusinessMutationAllowed,
    assertInitialSetupMutationAllowed,
    deviceMutationAvailability,
  } = useApp();
  const isRtl = language === 'ar';

  const [activeTab, setActiveTab] = useState<'identity' | 'logo' | 'contact' | 'fiscal' | 'structure' | 'clouds'>('identity');
  const [formData, setFormData] = useState<EstablishmentProfile>(() => {
    return establishmentProfile || DEFAULT_ESTABLISHMENT_PROFILE;
  });

  const [customLogoPreview, setCustomLogoPreview] = useState<string>(
    establishmentProfile?.logoUrl || PRESET_HOTEL_LOGOS[0].svgDataUrl
  );
  const fileInputRef = useRef<HTMLInputElement>(null);
  const mdbInputRef = useRef<HTMLInputElement>(null);
  const [buildingName, setBuildingName] = useState('Bâtiment principal');
  const [buildingNo, setBuildingNo] = useState('1');
  const [floorNo, setFloorNo] = useState('0');
  const [roomWing, setRoomWing] = useState('Aile Nord');
  const [roomPrefix, setRoomPrefix] = useState('');
  const [roomStart, setRoomStart] = useState('101');
  const [roomCount, setRoomCount] = useState('10');
  const [selectedGroupingMode, setSelectedGroupingMode] = useState<'floor' | 'wing' | 'floor_wing'>(
    formData.roomGroupingMode || 'floor'
  );
  const [editingRoomWing, setEditingRoomWing] = useState<Record<string, string>>({});
  const [editingRoomFloor, setEditingRoomFloor] = useState<Record<string, string>>({});
  const [structureMessage, setStructureMessage] = useState('');
  const [logoError, setLogoError] = useState('');
  const [isImportingMdb, setIsImportingMdb] = useState(false);
  const [mdbBackups, setMdbBackups] = useState<MdbBackupFile[] | null>(null);
  const [isPickingBackups, setIsPickingBackups] = useState(false);
  const cardLockPaths = useMemo(() => getCardLockMdbPaths(), []);

  React.useEffect(() => {
    if (!isOpen || isFirstLaunch) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, isFirstLaunch, onClose]);

  if (!isOpen) return null;

  const handleRecoveredCloudProfile = (recovered: Partial<EstablishmentProfile>) => {
    setFormData((prev) => ({
      ...prev,
      name: prev.name.trim() ? prev.name : (recovered.name ?? prev.name),
      address: prev.address.trim() ? prev.address : (recovered.address ?? prev.address),
      city: prev.city.trim() ? prev.city : (recovered.city ?? prev.city),
      country: prev.country.trim() ? prev.country : (recovered.country ?? prev.country),
      phone: prev.phone.trim() ? prev.phone : (recovered.phone ?? prev.phone),
      email: prev.email.trim() ? prev.email : (recovered.email ?? prev.email),
      website: prev.website?.trim() ? prev.website : (recovered.website ?? prev.website),
      stars: prev.stars > 0 ? prev.stars : (recovered.stars ?? prev.stars),
      taxNumber: prev.taxNumber?.trim() ? prev.taxNumber : (recovered.taxNumber ?? prev.taxNumber),
      tradeRegisterNumber: prev.tradeRegisterNumber?.trim() ? prev.tradeRegisterNumber : (recovered.tradeRegisterNumber ?? prev.tradeRegisterNumber),
      bankName: prev.bankName?.trim() ? prev.bankName : (recovered.bankName ?? prev.bankName),
      bankAccountRib: prev.bankAccountRib?.trim() ? prev.bankAccountRib : (recovered.bankAccountRib ?? prev.bankAccountRib),
      defaultCurrency: prev.defaultCurrency || recovered.defaultCurrency || 'DA',
      checkInTime: prev.checkInTime || recovered.checkInTime || '14:00',
      checkOutTime: prev.checkOutTime || recovered.checkOutTime || '12:00',
    }));
    if (recovered.logoUrl && (!formData.logoUrl || formData.logoUrl === PRESET_HOTEL_LOGOS[0].svgDataUrl)) {
      setCustomLogoPreview(recovered.logoUrl);
    }
  };

  const handleLogoUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (file.size > 2 * 1024 * 1024) {
      setLogoError("L'image ne doit pas dépasser 2 Mo pour des performances optimales.");
      return;
    }
    setLogoError('');

    const reader = new FileReader();
    reader.onload = (event) => {
      const result = event.target?.result as string;
      if (result) {
        setCustomLogoPreview(result);
        setFormData((prev) => ({ ...prev, logoUrl: result }));
        playClickFeedback();
      }
    };
    reader.readAsDataURL(file);
  };

  const handleSelectPresetLogo = (dataUrl: string) => {
    setLogoError('');
    setCustomLogoPreview(dataUrl);
    setFormData((prev) => ({ ...prev, logoUrl: dataUrl }));
    playClickFeedback();
  };

  const handleCreateRooms = () => {
    const bNo = Number(buildingNo);
    const fNo = Number(floorNo);
    const start = Number(roomStart);
    const count = Number(roomCount);
    if (!buildingName.trim() || !Number.isInteger(bNo) || bNo < 1 || !Number.isInteger(fNo) || fNo < 0 ||
        !Number.isInteger(start) || start < 1 || !Number.isInteger(count) || count < 1 || count > 300) {
      setStructureMessage('Vérifiez le bâtiment, l’étage et la plage de numéros (1 à 300 chambres).');
      return;
    }
    const groupId = `manual-building-${bNo}`;
    const existing = resourceGroups.find((group) => group.id === groupId);
    const existingNumbers = new Set((existing?.resources || []).map((room) => room.name));
    const additions = Array.from({ length: count }, (_, index) => {
      const number = String(start + index);
      return {
        id: `manual-room-${bNo}-${fNo}-${number}`,
        name: `${roomPrefix.trim()}${number}`,
        type: 'Chambre',
        sector: 'hotel' as const,
        pricePerDay: 0,
        housekeepingStatus: 'clean' as const,
        capacity: 1,
        building: String(bNo),
        floor: String(fNo),
        wing: roomWing.trim() || undefined,
        workspaceId: activeWorkspaceId,
        establishmentId: selectedEstablishmentId !== 'all'
          ? selectedEstablishmentId
          : establishmentProfile?.id,
      };
    }).filter((room) => !existingNumbers.has(room.name));
    if (additions.length === 0) {
      setStructureMessage('Aucune chambre créée : ces numéros existent déjà dans ce bâtiment.');
      return;
    }
    const nextGroup = {
      ...existing,
      id: groupId,
      workspaceId: activeWorkspaceId,
      establishmentId: selectedEstablishmentId !== 'all'
        ? selectedEstablishmentId
        : existing?.resources[0]?.establishmentId ?? establishmentProfile?.id,
      name: { fr: buildingName.trim(), en: buildingName.trim(), ar: buildingName.trim() },
      sector: 'hotel' as const,
      icon: 'Building',
      resources: [...(existing?.resources || []), ...additions],
    };
    setResourceGroups((prev) => existing
      ? prev.map((group) => group.id === groupId ? nextGroup : group)
      : [...prev, nextGroup]);
    setStructureMessage(`${additions.length} chambre(s) ajoutée(s) à ${buildingName}, étage ${fNo}${roomWing.trim() ? `, ${roomWing.trim()}` : ''}.`);
    playSuccessFeedback();
  };

  const importMdbFile = async (file: File) => {
    setIsImportingMdb(true);
    setStructureMessage('');
    try {
      if (isFirstLaunch) assertInitialSetupMutationAllowed();
      else assertBusinessMutationAllowed();
      const snapshot = await lockManager.previewMdb(file);
      if (snapshot.buildings.length === 0 && snapshot.rooms.length === 0) {
        throw new Error('Aucun bâtiment déclaré dans BuildingInfo ni aucune chambre valide dans RoomInfo. L’inventaire existant a été conservé.');
      }
      const planning = mdbSnapshotToPlanning(snapshot);
      const confirmed = window.confirm(
        `Confirmer l’import de « ${file.name} » ?\\n\\n` +
        `Bâtiments : ${snapshot.buildings.length}\\n` +
        `Chambres : ${snapshot.counts.rooms}\\n` +
        `Séjours liés : ${planning.bookings.length}\\n` +
        `Cartes : ${snapshot.counts.cards}\\n\\n` +
        'Les données de l’hôtel actif ne seront remplacées qu’après cette confirmation.'
      );
      if (!confirmed) {
        setStructureMessage('Import annulé : aucune donnée active n’a été modifiée.');
        return;
      }
      await lockManager.importMdbSnapshot(snapshot);
      const importedEstablishmentId = planning.establishmentId ?? (
        selectedEstablishmentId !== 'all' ? selectedEstablishmentId : establishmentProfile?.id
      );
      const importedGroups = planning.resourceGroups.map((group) => ({
        ...group,
        workspaceId: activeWorkspaceId,
        establishmentId: importedEstablishmentId,
        resources: group.resources.map((resource) => ({
          ...resource,
          workspaceId: activeWorkspaceId,
          establishmentId: importedEstablishmentId,
        })),
      }));
      const importedBookings = planning.bookings.map((booking) => ({
        ...booking,
        workspaceId: activeWorkspaceId,
        establishmentId: importedEstablishmentId,
      }));
      setResourceGroups((current) => [
        ...current.filter((group) => !group.id.startsWith('mdb-') && !DEMO_RESOURCE_GROUP_IDS.has(group.id)),
        ...importedGroups,
      ]);
      setSelectedEstablishmentId(importedEstablishmentId ?? 'all');
      setBookings((prev) => [
        ...prev.filter((booking) => booking.customMetadata?.source !== 'cardlock_mdb'),
        ...importedBookings,
      ]);
      const buildingSummary = planning.buildingStats.map((building) => `Bâtiment ${building.no} : ${building.rooms} chambre(s)`).join(' · ');
      const tableSummary = (snapshot.tables ?? []).map((table) => `${table.name}: ${table.rowCount} ligne(s)${table.readable ? '' : ' (illisible)'}`).join(', ');
      const allWarnings = [...snapshot.warnings, ...planning.warnings.filter((warning) => !snapshot.warnings.includes(warning))];
      // Windows virtualise les écritures de CardLock.exe : la copie de
      // Program Files reste figée alors que celle du VirtualStore est vivante.
      // Afficher la date du fichier évite d'importer une base obsolète.
      const sourceDate = snapshot.fileLastModified ? new Date(snapshot.fileLastModified) : null;
      const sourceDateValid = sourceDate !== null && !Number.isNaN(sourceDate.getTime());
      const sourceDateLabel = sourceDateValid
        ? ` · Fichier modifié le ${sourceDate.toLocaleDateString('fr-FR')}`
        : '';
      const sourceIsOld = sourceDateValid && Date.now() - sourceDate.getTime() > 90 * 86_400_000;
      setStructureMessage(`Import réussi : ${snapshot.counts.rooms} chambre(s) RoomInfo, ${snapshot.buildings.length} bâtiment(s), ${planning.bookings.length} séjour(s) liés, ${snapshot.counts.cards} carte(s). ${buildingSummary}. Tables : ${tableSummary}${sourceDateLabel}${sourceIsOld ? (cardLockPaths.liveMdbPath ? ` (copie ancienne : vérifiez la base vivante ${cardLockPaths.liveMdbPath})` : ' (copie ancienne : vérifiez la base vivante pour cette plateforme)') : ''}${planning.skippedGuests ? ` · ${planning.skippedGuests} séjour(s) non importé(s)` : ''}${allWarnings.length ? ' · Avertissements : ' + allWarnings.join(' ') : ''}`);
      playSuccessFeedback();
    } catch (error) {
      setStructureMessage(`Échec de l’import : ${error instanceof Error ? error.message : 'fichier illisible'}`);
    } finally {
      setIsImportingMdb(false);
    }
  };

  const handleMdbImport = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    await importMdbFile(file);
  };

  const handlePickBackupFolder = async () => {
    setIsPickingBackups(true);
    setStructureMessage('');
    try {
      const handle = await pickMdbBackupDirectory();
      if (!handle) return;
      const files = await listMdbBackups(handle);
      setMdbBackups(files);
      if (files.length === 0) setStructureMessage('Aucun fichier .mdb/.accdb trouvé dans ce dossier.');
    } catch (error) {
      setStructureMessage(`Lecture du dossier impossible : ${error instanceof Error ? error.message : 'erreur inconnue'}`);
    } finally {
      setIsPickingBackups(false);
    }
  };

  const handleSave = (e?: React.FormEvent) => {
    e?.preventDefault();
    const updated: EstablishmentProfile = {
      ...formData,
      roomGroupingMode: selectedGroupingMode,
      logoUrl: customLogoPreview,
      updatedAt: new Date().toISOString(),
    };

    setEstablishmentProfile(updated);
    if (updated.defaultCurrency && updated.defaultCurrency !== currency) {
      setCurrency(updated.defaultCurrency);
    }

    setHasOnboarded(true);
    localStorage.setItem('omnibook_onboarding_completed', 'true');
    playSuccessFeedback();
    onClose();
  };

  return (
    <div
      dir={isRtl ? 'rtl' : 'ltr'}
      className="fixed inset-0 z-[30000] flex items-center justify-center p-3 sm:p-5 bg-slate-950/75 backdrop-blur-sm pms-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="establishment-modal-title"
    >
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl max-w-4xl w-full shadow-2xl flex flex-col max-h-[94dvh] overflow-hidden pms-modal">
        {/* Modal Header */}
        <div className="px-3.5 sm:px-6 py-3 sm:py-4 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between bg-gradient-to-r from-blue-50/60 via-indigo-50/40 to-transparent dark:from-blue-950/30 dark:via-slate-900 dark:to-transparent shrink-0">
          <div className="flex items-center gap-2.5 sm:gap-3">
            <div className="w-9 h-9 sm:w-10 sm:h-10 rounded-xl sm:rounded-2xl bg-slate-900/5 dark:bg-white/5 ring-1 ring-slate-200 dark:ring-slate-700 overflow-hidden flex items-center justify-center shadow-xs shrink-0">
              {customLogoPreview ? (
                <img src={customLogoPreview} alt={formData.name || 'Logo'} className="w-full h-full object-contain" />
              ) : (
                <Building2 size={18} className="text-blue-600" />
              )}
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h2 id="establishment-modal-title" className="text-xs sm:text-base leading-snug font-extrabold text-slate-900 dark:text-white">
                  {isFirstLaunch
                    ? "Configuration Établissement"
                    : "Paramètres & Coordonnées Établissement"}
                </h2>
                {isFirstLaunch && (
                  <span className="text-[10px] font-bold text-amber-600 dark:text-amber-400">
                    · 1ère Ouverture
                  </span>
                )}
              </div>
              <p className="text-[10px] sm:text-xs text-slate-500 dark:text-slate-400">
                Coordonnées et logo pour factures officielles et documents d'accueil.
              </p>
            </div>
          </div>

          {!isFirstLaunch && (
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer shrink-0"
            >
              <X size={18} />
            </button>
          )}
        </div>

        {/* Tab Navigation */}
        <div className="flex border-b border-slate-200 dark:border-slate-800 px-2 sm:px-6 bg-slate-50/70 dark:bg-slate-850/50 gap-1 sm:gap-2 overflow-x-auto text-xs font-semibold no-scrollbar shrink-0">
          {[
            { id: 'identity', label: '1. Identité', fullLabel: '1. Identité & Type', icon: Building2 },
            { id: 'logo', label: '2. Logo', fullLabel: '2. Logo & Visuel', icon: ImageIcon },
            { id: 'contact', label: '3. Contact', fullLabel: '3. Adresse & Contact', icon: MapPin },
            { id: 'fiscal', label: '4. Fiscalité', fullLabel: '4. Fiscalité & RIB Bancaire', icon: Landmark },
            { id: 'structure', label: '5. Chambres', fullLabel: '5. Bâtiments & Chambres', icon: Layers },
            {
              id: 'clouds',
              label: getTranslation('setupTabCloudsShort', language),
              fullLabel: getTranslation('setupTabCloudsFull', language),
              icon: Cloud,
            },
          ].map((tab) => {
            const Icon = tab.icon;
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  setActiveTab(tab.id as any);
                  playClickFeedback();
                }}
                className={`py-2.5 sm:py-3 px-2 sm:px-3 border-b-2 flex items-center gap-1.5 whitespace-nowrap transition-colors cursor-pointer shrink-0 ${
                  isActive
                    ? 'border-blue-600 text-blue-600 dark:text-blue-400 font-bold'
                    : 'border-transparent text-slate-500 hover:text-slate-800 dark:hover:text-slate-200'
                }`}
              >
                <Icon size={14} />
                <span className="sm:hidden">{tab.label}</span>
                <span className="hidden sm:inline">{tab.fullLabel}</span>
              </button>
            );
          })}
        </div>

        {/* Form Body */}
        <form onSubmit={handleSave} className="flex-1 overflow-y-auto p-6 space-y-6 text-xs">
          {/* TAB 1: IDENTITY & TYPE */}
          {activeTab === 'identity' && (
            <div className="space-y-5 pms-fade">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="md:col-span-2">
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">
                    Nom Officiel de l'Établissement *
                  </label>
                  <input
                    type="text"
                    required
                    value={formData.name}
                    onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                    placeholder="Ex : Grand Hôtel Royal d'Oran, Resort des Palmiers"
                    className="w-full h-10 px-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 font-bold text-slate-900 dark:text-white text-sm focus:ring-2 focus:ring-blue-500"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Catégorie d'Établissement *
                  </label>
                  <select
                    value={formData.type}
                    onChange={(e) => {
                      const type = e.target.value as EstablishmentType;
                      const typeLabel =
                        type === 'hotel'
                          ? "Hôtel de Tourisme & Séjour"
                          : type === 'resort'
                          ? "Complexe Touristique & Resort Balnéaire"
                          : type === 'boutique'
                          ? "Boutique Hôtel de Charme"
                          : type === 'business'
                          ? "Hôtel d'Affaires & Centre de Conférences"
                          : type === 'residence'
                          ? "Résidence Hôtelière & Suites Meublées"
                          : type === 'spa_clinic'
                          ? "Centre Thermal & Spa de Récupération"
                          : "Établissement Hôtelier";
                      setFormData({ ...formData, type, typeLabel });
                    }}
                    className="w-full h-10 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100"
                  >
                    <option value="hotel">Hôtel Classique / Hôtel de Ville</option>
                    <option value="resort">Complexe Touristique / Resort Balnéaire</option>
                    <option value="boutique">Boutique Hôtel / Établissement de Charme</option>
                    <option value="business">Hôtel d'Affaires & Congrès</option>
                    <option value="residence">Résidence Hôtelière / Appart'Hôtel</option>
                    <option value="spa_clinic">Spa de Séjour / Cure Thermale</option>
                    <option value="motel">Motel / Auberge</option>
                    <option value="other">Autre Établissement d'Hébergement</option>
                  </select>
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Sous-titre / Type visible sur facture
                  </label>
                  <input
                    type="text"
                    value={formData.typeLabel}
                    onChange={(e) => setFormData({ ...formData, typeLabel: e.target.value })}
                    placeholder="Ex : Hôtel 4 Étoiles & Spa"
                    className="w-full h-10 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Classification (Étoiles)
                  </label>
                  <div className="flex items-center gap-1.5 h-10 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800">
                    {[1, 2, 3, 4, 5].map((star) => (
                      <button
                        key={star}
                        type="button"
                        onClick={() => {
                          setFormData({ ...formData, stars: star });
                          playClickFeedback();
                        }}
                        aria-label={"Définir le classement à " + star + " étoile(s)"} aria-pressed={star === formData.stars} className="p-1 rounded-md hover:bg-amber-50 dark:hover:bg-amber-950/30 transition-colors"
                      >
                        <Star
                          size={18}
                          className={star <= formData.stars ? 'fill-amber-400 text-amber-400' : 'text-slate-300 dark:text-slate-600'}
                        />
                      </button>
                    ))}
                    <span className="ml-2 font-bold text-slate-700 dark:text-slate-300 text-xs">
                      {formData.stars === 5 ? '5 étoiles' : `${formData.stars} étoiles`}
                    </span>
                  </div>
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Devise de Facturation Principale
                  </label>
                  <select
                    value={formData.defaultCurrency}
                    onChange={(e) => setFormData({ ...formData, defaultCurrency: e.target.value })}
                    className="w-full h-10 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 font-bold text-slate-900 dark:text-white"
                  >
                    <option value="DA">Dinar Algérien (DA / DZD)</option>
                    <option value="€">Euro (€ / EUR)</option>
                    <option value="$">Dollar US ($ / USD)</option>
                    <option value="SAR">Riyal Saoudien (SAR)</option>
                    <option value="£">Livre Sterling (£ / GBP)</option>
                    <option value="CAD">Dollar Canadien (CAD)</option>
                  </select>
                </div>

                <div className="md:col-span-2">
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Slogan ou Devise de l'Hôtel (Inclus en sous-titre)
                  </label>
                  <input
                    type="text"
                    value={formData.slogan || ''}
                    onChange={(e) => setFormData({ ...formData, slogan: e.target.value })}
                    placeholder="Ex : L'art de l'hospitalité méditerranéenne & du confort moderne"
                    className="w-full h-10 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100 italic"
                  />
                </div>
              </div>
            </div>
          )}

          {/* TAB 2: LOGO & VISUAL */}
          {activeTab === 'logo' && (
            <div className="space-y-6 pms-fade">
              <div className="flex flex-col sm:flex-row items-center gap-6 p-4 rounded-2xl bg-slate-50 dark:bg-slate-850 border border-slate-200 dark:border-slate-800">
                {/* Logo Preview */}
                <div className="relative w-28 h-28 rounded-2xl bg-white dark:bg-slate-900 border-2 border-dashed border-blue-400 dark:border-blue-500/50 flex items-center justify-center p-2 shadow-inner shrink-0 overflow-hidden">
                  {customLogoPreview ? (
                    <img
                      src={customLogoPreview}
                      alt="Logo Aperçu"
                      className="max-w-full max-h-full object-contain"
                    />
                  ) : (
                    <Building2 size={36} className="text-slate-400" />
                  )}
                </div>

                {/* Upload action */}
                <div className="space-y-2 text-center sm:text-left flex-1">
                  <h4 className="font-extrabold text-sm text-slate-900 dark:text-white">
                    Téléversez le Logo Officiel de votre Établissement
                  </h4>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Formats acceptés : PNG, JPG, WebP ou SVG (fond transparent recommandé). Taille maximale : 2 Mo.
                    Ce logo s'affiche en grand sur l'en-tête de toutes vos factures et devis officiels.
                  </p>
                  <div className="pt-1 flex flex-wrap gap-2 justify-center sm:justify-start">
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white font-bold rounded-xl flex items-center gap-2 transition-colors cursor-pointer shadow-xs"
                    >
                      <Upload size={14} />
                      <span>Choisir un fichier image</span>
                    </button>
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept="image/png,image/jpeg,image/webp,image/svg+xml"
                      onChange={handleLogoUpload}
                      className="hidden"
                    />
                  </div>
                  {logoError && (
                    <p role="alert" className="text-xs font-semibold text-rose-600 dark:text-rose-400">
                      {logoError}
                    </p>
                  )}
                </div>
              </div>

              {/* Preset Logos library */}
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <h4 className="font-bold text-slate-800 dark:text-slate-200">
                    Ou choisissez un Blason Préconfiguré Haute Définition :
                  </h4>
                  <span className="text-[11px] text-slate-400">Prêt pour impression PDF</span>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                  {PRESET_HOTEL_LOGOS.map((preset) => {
                    const isSelected = customLogoPreview === preset.svgDataUrl;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => handleSelectPresetLogo(preset.svgDataUrl)}
                        className={`p-3 rounded-2xl border text-left flex items-center gap-3 transition cursor-pointer ${
                          isSelected
                            ? 'border-blue-600 bg-blue-50/50 dark:bg-blue-950/40 shadow-xs ring-2 ring-blue-500/20'
                            : 'border-slate-200 dark:border-slate-700 hover:border-slate-300 dark:hover:border-slate-600 bg-white dark:bg-slate-800'
                        }`}
                      >
                        <img
                          src={preset.svgDataUrl}
                          alt={preset.name}
                          className="w-12 h-12 rounded-xl shrink-0 object-contain shadow-xs"
                        />
                        <div className="min-w-0">
                          <p className="font-bold text-slate-900 dark:text-white truncate text-xs">
                            {preset.name}
                          </p>
                          <p className="text-[10px] text-slate-400 truncate">{preset.category}</p>
                        </div>
                        {isSelected && (
                          <div className="ml-auto w-5 h-5 rounded-full bg-blue-600 text-white flex items-center justify-center shrink-0">
                            <Check size={12} strokeWidth={3} />
                          </div>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}

          {/* TAB 3: CONTACT & LOCATION */}
          {activeTab === 'contact' && (
            <div className="space-y-4 pms-fade">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="md:col-span-2">
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Adresse physique complète *
                  </label>
                  <input
                    type="text"
                    required
                    value={formData.address}
                    onChange={(e) => setFormData({ ...formData, address: e.target.value })}
                    placeholder="Ex : 14 Boulevard Front de Mer, Les Falaises"
                    className="w-full h-10 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Ville *
                  </label>
                  <input
                    type="text"
                    required
                    value={formData.city}
                    onChange={(e) => setFormData({ ...formData, city: e.target.value })}
                    placeholder="Ex : Oran"
                    className="w-full h-10 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Code Postal & Wilaya / Région
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      type="text"
                      value={formData.postalCode || ''}
                      onChange={(e) => setFormData({ ...formData, postalCode: e.target.value })}
                      placeholder="31000"
                      className="w-full h-10 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100"
                    />
                    <input
                      type="text"
                      value={formData.region || ''}
                      onChange={(e) => setFormData({ ...formData, region: e.target.value })}
                      placeholder="Wilaya d'Oran"
                      className="w-full h-10 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100"
                    />
                  </div>
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Pays *
                  </label>
                  <input
                    type="text"
                    required
                    value={formData.country}
                    onChange={(e) => setFormData({ ...formData, country: e.target.value })}
                    placeholder="Algérie, France, etc."
                    className="w-full h-10 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Téléphone Standard Principal *
                  </label>
                  <input
                    type="tel"
                    required
                    value={formData.phone}
                    onChange={(e) => setFormData({ ...formData, phone: e.target.value })}
                    placeholder="+213 (0) 41 29 00 00"
                    className="w-full h-10 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 font-mono text-slate-800 dark:text-slate-100"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Téléphone Mobile / Réception 24h
                  </label>
                  <input
                    type="tel"
                    value={formData.phoneSecondary || ''}
                    onChange={(e) => setFormData({ ...formData, phoneSecondary: e.target.value })}
                    placeholder="+213 (0) 550 12 34 56"
                    className="w-full h-10 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 font-mono text-slate-800 dark:text-slate-100"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    E-mail Officiel de Réservation & Factures *
                  </label>
                  <input
                    type="email"
                    required
                    value={formData.email}
                    onChange={(e) => setFormData({ ...formData, email: e.target.value })}
                    placeholder="reservations@hotel-oran.com"
                    className="w-full h-10 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Site Web Officiel
                  </label>
                  <input
                    type="text"
                    value={formData.website || ''}
                    onChange={(e) => setFormData({ ...formData, website: e.target.value })}
                    placeholder="www.grandhotel-oran.com"
                    className="w-full h-10 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100"
                  />
                </div>
              </div>
            </div>
          )}

          {/* TAB 4: FISCAL & BANKING (INVOICES & QUOTES) */}
          {activeTab === 'fiscal' && (
            <div className="space-y-4 pms-fade">
              <div className="p-3 bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-900 rounded-xl text-blue-900 dark:text-blue-300 leading-relaxed text-xs">
                Ces mentions légales obligatoires apparaitront dans le pied de page et les mentions fiscales de toutes vos <strong>factures</strong> et de vos <strong>devis</strong>, assurant une parfaite conformité comptable.
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Numéro d'Identification Fiscale (NIF)
                  </label>
                  <input
                    type="text"
                    value={formData.taxNumber || ''}
                    onChange={(e) => setFormData({ ...formData, taxNumber: e.target.value })}
                    placeholder="Ex : 001231019000045"
                    className="w-full h-10 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 font-mono text-slate-800 dark:text-slate-100"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Registre de Commerce (RC / SIRET)
                  </label>
                  <input
                    type="text"
                    value={formData.tradeRegisterNumber || ''}
                    onChange={(e) => setFormData({ ...formData, tradeRegisterNumber: e.target.value })}
                    placeholder="Ex : 31/00-1984250B20"
                    className="w-full h-10 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 font-mono text-slate-800 dark:text-slate-100"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Numéro d'Identification Statistique (NIS)
                  </label>
                  <input
                    type="text"
                    value={formData.statisticalIdNumber || ''}
                    onChange={(e) => setFormData({ ...formData, statisticalIdNumber: e.target.value })}
                    placeholder="Ex : 099031010045678"
                    className="w-full h-10 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 font-mono text-slate-800 dark:text-slate-100"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Article d'Imposition (AI)
                  </label>
                  <input
                    type="text"
                    value={formData.taxArticleNumber || ''}
                    onChange={(e) => setFormData({ ...formData, taxArticleNumber: e.target.value })}
                    placeholder="Ex : 31012450099"
                    className="w-full h-10 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 font-mono text-slate-800 dark:text-slate-100"
                  />
                </div>

                <div className="md:col-span-2 pt-2 border-t border-slate-200 dark:border-slate-800">
                  <h4 className="font-bold text-slate-900 dark:text-white mb-2 flex items-center gap-2">
                    <Landmark size={15} className="text-emerald-600" />
                    <span>Coordonnées Bancaires de l'Hôtel (Pour virement des clients)</span>
                  </h4>
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Banque Domiciliataire
                  </label>
                  <input
                    type="text"
                    value={formData.bankName || ''}
                    onChange={(e) => setFormData({ ...formData, bankName: e.target.value })}
                    placeholder="Ex : Banque Nationale d'Algérie (BNA) - Agence Oran"
                    className="w-full h-10 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Relevé d'Identité Bancaire (RIB / IBAN)
                  </label>
                  <input
                    type="text"
                    value={formData.bankAccountRib || ''}
                    onChange={(e) => setFormData({ ...formData, bankAccountRib: e.target.value })}
                    placeholder="Ex : 001 00450 0200012345 67"
                    className="w-full h-10 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 font-mono text-slate-800 dark:text-slate-100"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Code BIC / SWIFT (Pour règlements internationaux)
                  </label>
                  <input
                    type="text"
                    value={formData.bankSwift || ''}
                    onChange={(e) => setFormData({ ...formData, bankSwift: e.target.value })}
                    placeholder="Ex : BNALDZAL045"
                    className="w-full h-10 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 font-mono text-slate-800 dark:text-slate-100"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Horaires Réception (Check-in / Check-out)
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      type="text"
                      value={formData.checkInTime}
                      onChange={(e) => setFormData({ ...formData, checkInTime: e.target.value })}
                      placeholder="Arrivée : 14:00"
                      className="w-full h-10 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100"
                    />
                    <input
                      type="text"
                      value={formData.checkOutTime}
                      onChange={(e) => setFormData({ ...formData, checkOutTime: e.target.value })}
                      placeholder="Départ : 12:00"
                      className="w-full h-10 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100"
                    />
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* TAB 5: BUILDINGS, FLOORS AND ROOMS */}
          {activeTab === 'structure' && (
            <div className="space-y-5 pms-fade">
              <section className="rounded-2xl border border-blue-200 dark:border-blue-900 bg-blue-50/70 dark:bg-blue-950/20 p-4 space-y-3">
                <div className="flex items-center gap-2 text-blue-900 dark:text-blue-200 font-extrabold text-sm">
                  <Database size={17} /> Importer la base proUSB CardLock.mdb
                </div>
                <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                  Sélectionnez la base existante depuis Windows. Pour importer les données à jour, privilégiez la copie VirtualStore si elle existe. L’application ne peut pas accéder seule à un chemin local Windows.
                </p>
                <div className="text-[11px] text-slate-500 dark:text-slate-400 space-y-1 break-all">
                  {cardLockPaths.liveMdbPath && <p><strong>Base vivante (chemin exact, {cardLockPaths.platform}) :</strong> <span className="font-mono">{cardLockPaths.liveMdbPath}</span></p>}
                  {null}
                  {!cardLockPaths.liveMdbPath && <p>{cardLockPaths.accessNote}</p>}
                </div>
                <input ref={mdbInputRef} type="file" accept=".mdb,application/x-msaccess" disabled={isImportingMdb || (!deviceMutationAvailability.canMutate && !isFirstLaunch)} onChange={handleMdbImport} className="hidden" />
                <div className="flex flex-wrap gap-2">
                  <button type="button" disabled={isImportingMdb || (!deviceMutationAvailability.canMutate && !isFirstLaunch)} onClick={() => mdbInputRef.current?.click()}
                    className="px-4 py-2.5 bg-blue-600 hover:bg-blue-700 text-white rounded-xl font-bold text-xs flex items-center gap-2 disabled:opacity-60">
                    <Upload size={15} /> {isImportingMdb ? 'Analyse de la base en cours…' : 'Choisir CardLock.mdb'}
                  </button>
                  {canListDirectory() && (
                    <button type="button" disabled={isImportingMdb || isPickingBackups} onClick={() => void handlePickBackupFolder()}
                      className="px-4 py-2.5 bg-slate-900 hover:bg-slate-800 text-white dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white rounded-xl font-bold text-xs flex items-center gap-2 disabled:opacity-60">
                      <History size={15} /> {isPickingBackups ? 'Lecture du dossier…' : 'Restaurer une sauvegarde CardLock'}
                    </button>
                  )}
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 break-all">
                  {cardLockPaths.backupDirectoryPath ? (
                    <>Sauvegardes automatiques (chemin exact, {cardLockPaths.platform}) : <span className="font-mono">{cardLockPaths.backupDirectoryPath}</span> (ex. CardLock260611.MDB → CardLock261104.MDB).</>
                  ) : (
                    <>{cardLockPaths.accessNote}</>
                  )}
                  {!canListDirectory() && cardLockPaths.backupDirectoryPath && ' Ouvrez ce dossier manuellement avec « Choisir CardLock.mdb ».'}
                </p>
                {mdbBackups && mdbBackups.length > 0 && (
                  <div className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white/70 dark:bg-slate-900/50 p-2 space-y-1 max-h-56 overflow-y-auto">
                    <p className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 px-1">
                      {mdbBackups.length} sauvegarde(s) trouvée(s) — cliquez pour restaurer
                    </p>
                    {mdbBackups.map((backup) => (
                      <button key={backup.name} type="button" disabled={isImportingMdb}
                        onClick={() => void importMdbFile(backup.file)}
                        className="w-full flex items-center justify-between gap-3 rounded-lg px-2 py-2 text-left text-xs hover:bg-blue-50 dark:hover:bg-blue-950/40 transition-colors disabled:opacity-60">
                        <span className="font-mono truncate">{backup.name}</span>
                        <span className="shrink-0 text-[11px] text-slate-500 dark:text-slate-400">
                          {backup.lastModified ? new Date(backup.lastModified).toLocaleString('fr-FR') : '—'}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
                {(() => {
                  const status = lockManager.getMdbStatus();
                  return status.connected ? (
                    <p className="text-xs text-emerald-700 dark:text-emerald-300">Base chargée : {status.source} — {status.rooms} chambres, {status.guests} séjours, {status.cards} cartes.</p>
                  ) : null;
                })()}
              </section>

              {/* ROOM GROUPING MODE SELECTION */}
              <section className="rounded-2xl border border-blue-200 dark:border-blue-900 bg-blue-50/60 dark:bg-blue-950/20 p-4 space-y-3">
                <div className="flex items-center gap-2 font-extrabold text-blue-900 dark:text-blue-200 text-sm">
                  <Layers size={17} />
                  <span>Mode de regroupement dans le planning Gantt (En-têtes repliables)</span>
                </div>
                <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                  Choisissez comment organiser et regrouper visuellement les chambres dans le planning Gantt. Chaque groupe formera un en-tête repliable permettant d'afficher ou masquer les chambres en un clic.
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-1">
                  <button
                    type="button"
                    onClick={() => setSelectedGroupingMode('floor')}
                    className={`p-3 rounded-xl border text-left cursor-pointer transition-all ${
                      selectedGroupingMode === 'floor'
                        ? 'border-blue-500 bg-blue-600 text-white shadow-xs font-bold'
                        : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:border-slate-300'
                    }`}
                  >
                    <div className="text-xs font-bold">🏢 Par Étage</div>
                    <div className={`text-[10px] mt-1 ${selectedGroupingMode === 'floor' ? 'text-blue-100' : 'text-slate-500 dark:text-slate-400'}`}>
                      Étage 1, Étage 2, Étage 3…
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => setSelectedGroupingMode('wing')}
                    className={`p-3 rounded-xl border text-left cursor-pointer transition-all ${
                      selectedGroupingMode === 'wing'
                        ? 'border-blue-500 bg-blue-600 text-white shadow-xs font-bold'
                        : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:border-slate-300'
                    }`}
                  >
                    <div className="text-xs font-bold">🏛️ Par Aile / Section</div>
                    <div className={`text-[10px] mt-1 ${selectedGroupingMode === 'wing' ? 'text-blue-100' : 'text-slate-500 dark:text-slate-400'}`}>
                      Aile Nord, Aile Sud, Aile Mer, Villas…
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => setSelectedGroupingMode('floor_wing')}
                    className={`p-3 rounded-xl border text-left cursor-pointer transition-all ${
                      selectedGroupingMode === 'floor_wing'
                        ? 'border-blue-500 bg-blue-600 text-white shadow-xs font-bold'
                        : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:border-slate-300'
                    }`}
                  >
                    <div className="text-xs font-bold">📑 Par Étage & Aile</div>
                    <div className={`text-[10px] mt-1 ${selectedGroupingMode === 'floor_wing' ? 'text-blue-100' : 'text-slate-500 dark:text-slate-400'}`}>
                      Étage 1 — Aile Nord, Étage 1 — Aile Sud…
                    </div>
                  </button>
                </div>
              </section>

              <section className="rounded-2xl border border-slate-200 dark:border-slate-700 p-4 space-y-4">
                <div className="flex items-center gap-2 font-extrabold text-slate-900 dark:text-white text-sm">
                  <Building2 size={17} /> Créer la structure manuellement
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Créez un bâtiment, choisissez son étage, son aile et générez une plage de chambres. Les numéros déjà présents dans ce bâtiment sont ignorés.
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3">
                  <label className="space-y-1">
                    <span className="block font-semibold text-slate-700 dark:text-slate-300 text-xs">Nom du bâtiment</span>
                    <input value={buildingName} onChange={(e) => setBuildingName(e.target.value)} className="w-full h-10 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white font-medium focus:ring-2 focus:ring-blue-500 outline-none text-xs" placeholder="Bâtiment principal" />
                  </label>
                  <label className="space-y-1">
                    <span className="block font-semibold text-slate-700 dark:text-slate-300 text-xs">N° bâtiment</span>
                    <input type="number" min="1" value={buildingNo} onChange={(e) => setBuildingNo(e.target.value)} className="w-full h-10 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white font-medium focus:ring-2 focus:ring-blue-500 outline-none text-xs" />
                  </label>
                  <label className="space-y-1">
                    <span className="block font-semibold text-slate-700 dark:text-slate-300 text-xs">Étage (0 = rez-de-chaussée)</span>
                    <input type="number" min="0" value={floorNo} onChange={(e) => setFloorNo(e.target.value)} className="w-full h-10 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white font-medium focus:ring-2 focus:ring-blue-500 outline-none text-xs" />
                  </label>
                  <label className="space-y-1">
                    <span className="block font-semibold text-slate-700 dark:text-slate-300 text-xs">Aile / Section</span>
                    <input value={roomWing} onChange={(e) => setRoomWing(e.target.value)} className="w-full h-10 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white font-medium focus:ring-2 focus:ring-blue-500 outline-none text-xs" placeholder="Ex. Aile Nord, Aile Sud, Wing A" />
                  </label>
                  <label className="space-y-1">
                    <span className="block font-semibold text-slate-700 dark:text-slate-300 text-xs">Préfixe facultatif</span>
                    <input value={roomPrefix} onChange={(e) => setRoomPrefix(e.target.value)} className="w-full h-10 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white font-medium focus:ring-2 focus:ring-blue-500 outline-none text-xs" placeholder="Ex. A-" />
                  </label>
                  <label className="space-y-1">
                    <span className="block font-semibold text-slate-700 dark:text-slate-300 text-xs">Premier numéro</span>
                    <input type="number" min="1" value={roomStart} onChange={(e) => setRoomStart(e.target.value)} className="w-full h-10 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white font-medium focus:ring-2 focus:ring-blue-500 outline-none text-xs" />
                  </label>
                  <label className="space-y-1 sm:col-span-2 md:col-span-3">
                    <span className="block font-semibold text-slate-700 dark:text-slate-300 text-xs">Nombre de chambres à créer</span>
                    <input type="number" min="1" max="300" value={roomCount} onChange={(e) => setRoomCount(e.target.value)} className="w-full h-10 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white font-medium focus:ring-2 focus:ring-blue-500 outline-none text-xs" />
                  </label>
                </div>
                <button type="button" onClick={handleCreateRooms} className="px-4 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl font-bold text-xs flex items-center gap-2 cursor-pointer shadow-xs">
                  <Plus size={15} /> Créer les chambres
                </button>
              </section>

              {/* ROOM INVENTORY & WING/FLOOR MANAGER */}
              <section className="rounded-2xl border border-slate-200 dark:border-slate-700 p-4 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 font-extrabold text-slate-900 dark:text-white text-sm">
                    <Building2 size={17} />
                    <span>Affectation des Étages et Ailes des chambres existantes</span>
                  </div>
                  <span className="text-[11px] text-slate-500 font-mono">
                    {resourceGroups.reduce((tot, g) => tot + g.resources.length, 0)} chambre(s)
                  </span>
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Modifiez directement l'étage ou l'aile de chaque chambre pour que le planning Gantt affiche vos en-têtes repliables personnalisés.
                </p>

                <div className="space-y-3 max-h-64 overflow-y-auto pr-1">
                  {resourceGroups.map((grp) => (
                    <div key={grp.id} className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 p-2.5 space-y-2">
                      <div className="flex items-center justify-between text-xs font-bold text-slate-800 dark:text-slate-200 border-b border-slate-200 dark:border-slate-800 pb-1.5">
                        <span>{grp.name.fr || grp.name.en}</span>
                        <span className="text-[10px] text-slate-500">{grp.resources.length} chambres</span>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2">
                        {grp.resources.map((res) => (
                          <div key={res.id} className="p-2 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex flex-col gap-1.5 text-xs">
                            <div className="flex items-center justify-between">
                              <span className="font-bold text-blue-600 dark:text-blue-400">{res.name}</span>
                              <span className="text-[10px] text-slate-500 truncate max-w-[100px]">{res.type}</span>
                            </div>
                            <div className="grid grid-cols-2 gap-1.5 text-[10px]">
                              <div>
                                <span className="text-slate-400 block">Étage</span>
                                <input
                                  type="text"
                                  value={editingRoomFloor[res.id] !== undefined ? editingRoomFloor[res.id] : (res.floor || '1')}
                                  onChange={(e) => {
                                    const val = e.target.value;
                                    setEditingRoomFloor((prev) => ({ ...prev, [res.id]: val }));
                                    setResourceGroups((current) =>
                                      current.map((g) =>
                                        g.id === grp.id
                                          ? {
                                              ...g,
                                              resources: g.resources.map((r) =>
                                                r.id === res.id ? { ...r, floor: val } : r
                                              ),
                                            }
                                          : g
                                      )
                                    );
                                  }}
                                  className="w-full px-1.5 py-0.5 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 font-mono"
                                  placeholder="1"
                                />
                              </div>
                              <div>
                                <span className="text-slate-400 block">Aile</span>
                                <input
                                  type="text"
                                  value={editingRoomWing[res.id] !== undefined ? editingRoomWing[res.id] : (res.wing || '')}
                                  onChange={(e) => {
                                    const val = e.target.value;
                                    setEditingRoomWing((prev) => ({ ...prev, [res.id]: val }));
                                    setResourceGroups((current) =>
                                      current.map((g) =>
                                        g.id === grp.id
                                          ? {
                                              ...g,
                                              resources: g.resources.map((r) =>
                                                r.id === res.id ? { ...r, wing: val } : r
                                              ),
                                            }
                                          : g
                                      )
                                    );
                                  }}
                                  className="w-full px-1.5 py-0.5 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-[10px]"
                                  placeholder="Aile Nord"
                                />
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </section>

              {structureMessage && <div role="status" className="rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 p-3 text-xs text-slate-700 dark:text-slate-200">{structureMessage}</div>}
            </div>
          )}

          {/* TAB 6: CLOUD DATABASES & AUTO-RECOVERY */}
          {activeTab === 'clouds' && (
            <CloudConfigPanel onRecoveredProfile={handleRecoveredCloudProfile} />
          )}

          {/* Modal Footer */}
          <div className="pt-4 border-t border-slate-100 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-1.5 text-[11px] text-slate-400 min-w-0">
              <ShieldCheck size={14} className="text-emerald-500 shrink-0" />
              <span>Données conservées en local et synchronisées avec vos factures</span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {isFirstLaunch && (
                <button
                  type="button"
                  onClick={() => {
                    localStorage.setItem('omnibook_onboarding_completed', 'true');
                    onClose();
                  }}
                  className="min-h-10 px-4 py-2 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-xl font-semibold transition-colors cursor-pointer"
                >
                  Découvrir avec le profil démo
                </button>
              )}

              <button
                type="button"
                onClick={() => handleSave()}
                className="min-h-10 px-5 py-2.5 bg-blue-600 hover:bg-blue-700 active:bg-blue-800 text-white font-extrabold rounded-xl shadow-md shadow-blue-500/20 transition flex items-center gap-2 cursor-pointer"
              >
                <CheckCircle2 size={16} />
                <span>Enregistrer & Appliquer à l'Établissement</span>
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
