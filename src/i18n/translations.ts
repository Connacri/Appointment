import { Language } from '../types/booking';

export const translations = {
  // Brand & Top Navigation
  brandName: {
    fr: 'APPOINTMENT PMS',
    en: 'APPOINTMENT PMS',
    ar: 'APPOINTMENT PMS',
  },
  tagline: {
    fr: 'Hôtellerie, Resort & Gestion PMS',
    en: 'Hospitality, Resort & PMS Management',
    ar: 'الفنادق، المنتجعات وإدارة المنشآت',
  },
  navExplore: {
    fr: 'Découvrir',
    en: 'Explore',
    ar: 'استكشاف',
  },
  navMyBookings: {
    fr: 'Mes Réservations',
    en: 'My Bookings',
    ar: 'حجوزاتي',
  },
  navCockpit: {
    fr: 'AGENTS.md Cockpit',
    en: 'AGENTS.md Cockpit',
    ar: 'لوحة AGENTS.md',
  },
  navLegal: {
    fr: 'Confidentialité & Compte',
    en: 'Privacy & Account',
    ar: 'الخصوصية والحساب',
  },

  // Sectors & Filters
  sectorAll: {
    fr: 'Tous les établissements',
    en: 'All Establishments',
    ar: 'جميع المنشآت',
  },
  sectorHotel: {
    fr: 'Hôtellerie & Séjours',
    en: 'Hotels & Stays',
    ar: 'الفنادق والإقامة',
  },
  sectorResort: {
    fr: 'Resort & Villas',
    en: 'Resort & Villas',
    ar: 'المنتجعات والفيلات',
  },
  sectorSelectBuilding: {
    fr: 'Sélectionner un bâtiment',
    en: 'Select a building',
    ar: 'اختر مبنى',
  },
  topbarAllBuildings: {
    fr: 'Tous les bâtiments',
    en: 'All buildings',
    ar: 'جميع المباني',
  },
  topbarNoLocalBuildings: {
    fr: 'Aucun bâtiment dans la base locale.',
    en: 'No building in the local database.',
    ar: 'لا توجد مبانٍ في قاعدة البيانات المحلية.',
  },
  topbarAddBuilding: {
    fr: 'Créer un établissement',
    en: 'Create an establishment',
    ar: 'إنشاء منشأة',
  },

  // Search & Sorting
  searchPlaceholder: {
    fr: 'Rechercher une chambre, une villa, un bungalow ou un client...',
    en: 'Search a room, villa, bungalow, or guest...',
    ar: 'ابحث عن غرفة، فيلا، بنغلو، أو نزيل...',
  },
  filterBy: {
    fr: 'Filtrer',
    en: 'Filter',
    ar: 'تصفية',
  },
  sortByPriceAsc: {
    fr: 'Prix : croissant',
    en: 'Price: Low to High',
    ar: 'السعر: من الأقل إلى الأعلى',
  },
  sortByRating: {
    fr: 'Meilleures notes',
    en: 'Top Rated',
    ar: 'الأعلى تقييماً',
  },

  // Hotel Card & Details
  perNight: {
    fr: '/ nuit',
    en: '/ night',
    ar: '/ ليلة',
  },
  capacityGuests: {
    fr: 'personnes max',
    en: 'guests max',
    ar: 'ضيوف كحد أقصى',
  },
  bookRoom: {
    fr: 'Réserver la chambre',
    en: 'Book Room',
    ar: 'حجز الغرفة',
  },
  checkIn: {
    fr: 'Date d\'arrivée',
    en: 'Check-in Date',
    ar: 'تاريخ الوصول',
  },
  checkOut: {
    fr: 'Date de départ',
    en: 'Check-out Date',
    ar: 'تاريخ المغادرة',
  },
  guestsCount: {
    fr: 'Nombre de voyageurs',
    en: 'Number of Guests',
    ar: 'عدد النزلاء',
  },
  boardOption: {
    fr: 'Formule repas',
    en: 'Meal Plan',
    ar: 'خطة الوجبات',
  },
  boardRoomOnly: {
    fr: 'Hébergement seul',
    en: 'Room only',
    ar: 'إقامة فقط بدون وجبات',
  },
  boardBreakfast: {
    fr: 'Petit-déjeuner buffet inclus (+25€/nuit)',
    en: 'Breakfast buffet included (+€25/night)',
    ar: 'شامل بوفيه الإفطار (+25 يورو/ليلة)',
  },
  boardHalfBoard: {
    fr: 'Demi-pension : Dîner gastronomique (+60€/nuit)',
    en: 'Half Board: Dinner included (+€60/night)',
    ar: 'نصف إقامة: عشاء فاخر (+60 يورو/ليلة)',
  },
  boardAllInclusive: {
    fr: 'Tout Inclus premium (+110€/nuit)',
    en: 'All Inclusive premium (+€110/night)',
    ar: 'شامل كلياً مميز (+110 يورو/ليلة)',
  },

  // Clinic Card & Details
  doctorConsultation: {
    fr: 'Consultation',
    en: 'Consultation',
    ar: 'الاستشارة',
  },
  consultationFee: {
    fr: 'Tarif consultation',
    en: 'Consultation Fee',
    ar: 'رسوم الكشف',
  },
  takeAppointment: {
    fr: 'Prendre rendez-vous',
    en: 'Book Appointment',
    ar: 'حجز موعد',
  },
  modeInPerson: {
    fr: 'Au cabinet médical',
    en: 'In-clinic visit',
    ar: 'في العيادة الطبية',
  },
  modeTeleconsultation: {
    fr: 'Téléconsultation vidéo',
    en: 'Video Teleconsultation',
    ar: 'استشارة فيديو عن بُعد',
  },
  selectTimeSlot: {
    fr: 'Sélectionner un créneau horaire',
    en: 'Select a Time Slot',
    ar: 'اختر التوقيت المناسب',
  },
  consultationReason: {
    fr: 'Motif de consultation',
    en: 'Consultation Reason',
    ar: 'سبب الزيارة أو الأعراض',
  },
  consultationReasonPlaceholder: {
    fr: 'Ex: Suivi régulier, bilan de santé, ordonnance, avis spécialisé...',
    en: 'e.g. Regular checkup, health assessment, renewal, specialist advice...',
    ar: 'مثال: فحص دوري، تقييم صحي، تجديد وصفة، استشارة متخصصة...',
  },
  doctorYearsExperience: {
    fr: 'ans d\'expérience',
    en: 'years of experience',
    ar: 'سنوات خبرة',
  },

  // Service & Other Appointments
  serviceDuration: {
    fr: 'Durée',
    en: 'Duration',
    ar: 'المدة',
  },
  minutes: {
    fr: 'minutes',
    en: 'minutes',
    ar: 'دقيقة',
  },
  bookService: {
    fr: 'Réserver la séance',
    en: 'Book Session',
    ar: 'حجز الجلسة',
  },

  // Customer Contact Info
  personalInfo: {
    fr: 'Coordonnées du bénéficiaire',
    en: 'Contact & Guest Details',
    ar: 'بيانات المستفيد أو النزيل',
  },
  fullName: {
    fr: 'Nom complet',
    en: 'Full Name',
    ar: 'الاسم الكامل',
  },
  emailAddress: {
    fr: 'Adresse e-mail (confirmation)',
    en: 'Email Address (for confirmation)',
    ar: 'البريد الإلكتروني (لتأكيد الحجز)',
  },
  phoneNumber: {
    fr: 'Numéro de téléphone',
    en: 'Phone Number',
    ar: 'رقم الهاتف للتواصل',
  },
  specialRequests: {
    fr: 'Demandes particulières ou remarques',
    en: 'Special Requests / Notes',
    ar: 'ملاحظات أو طلبات خاصة',
  },
  specialRequestsPlaceholder: {
    fr: 'Arrivée tardive, allergies, antécédents médicaux...',
    en: 'Late arrival, dietary allergies, medical notes...',
    ar: 'وصول متأخر، حساسية معينة، ملاحظات طبية...',
  },

  // Confirmation & Summary
  orderSummary: {
    fr: 'Récapitulatif de la réservation',
    en: 'Booking Summary',
    ar: 'ملخص الحجز والموعد',
  },
  totalToPay: {
    fr: 'Montant total estimé',
    en: 'Total Estimated Amount',
    ar: 'المبلغ الإجمالي المتوقع',
  },
  confirmAndPay: {
    fr: 'Confirmer la réservation',
    en: 'Confirm Booking',
    ar: 'تأكيد الحجز الآن',
  },
  cancelBtn: {
    fr: 'Fermer',
    en: 'Close',
    ar: 'إغلاق',
  },
  bookingConfirmedTitle: {
    fr: 'Réservation Confirmée !',
    en: 'Booking Confirmed!',
    ar: 'تم تأكيد الحجز بنجاح!',
  },
  bookingConfirmedMsg: {
    fr: 'Votre référence de dossier est active. Un e-mail avec tous les détails a été préparé.',
    en: 'Your reservation reference is active. An email with all booking details has been dispatched.',
    ar: 'تم تفعيل مرجع حجزك بنجاح. أرسلت تفاصيل الحجز إلى بريدك الإلكتروني.',
  },
  confirmationCode: {
    fr: 'Code de confirmation',
    en: 'Confirmation Code',
    ar: 'رمز تأكيد الحجز',
  },
  exportCalendar: {
    fr: 'Ajouter à mon agenda (.ics)',
    en: 'Add to Calendar (.ics)',
    ar: 'إضافة إلى التقويم (.ics)',
  },
  viewMyBookings: {
    fr: 'Consulter mes réservations',
    en: 'View My Bookings',
    ar: 'عرض قائمة حجوزاتي',
  },

  // My Bookings View
  myBookingsTitle: {
    fr: 'Mes Réservations & Rendez-vous',
    en: 'My Bookings & Appointments',
    ar: 'سجل حجوزاتي ومواعيدي',
  },
  filterUpcoming: {
    fr: 'À venir',
    en: 'Upcoming',
    ar: 'القادمة',
  },
  filterPast: {
    fr: 'Passées',
    en: 'Past',
    ar: 'السابقة',
  },
  filterCancelled: {
    fr: 'Annulées',
    en: 'Cancelled',
    ar: 'الملغاة',
  },
  statusConfirmed: {
    fr: 'Confirmé',
    en: 'Confirmed',
    ar: 'مؤكد',
  },
  statusPending: {
    fr: 'En attente',
    en: 'Pending',
    ar: 'قيد المراجعة',
  },
  statusCancelled: {
    fr: 'Annulé',
    en: 'Cancelled',
    ar: 'ملغى',
  },
  cancelReservation: {
    fr: 'Annuler la réservation',
    en: 'Cancel Booking',
    ar: 'إلغاء الحجز',
  },
  cancelConfirmPrompt: {
    fr: 'Êtes-vous sûr de vouloir annuler ce rendez-vous / cette réservation ?',
    en: 'Are you sure you want to cancel this booking/appointment?',
    ar: 'هل أنت متأكد من رغبتك في إلغاء هذا الحجز أو الموعد؟',
  },
  noBookingsFound: {
    fr: 'Aucune réservation trouvée dans cette catégorie.',
    en: 'No bookings found in this category.',
    ar: 'لم يتم العثور على أي حجز في هذا القسم.',
  },
  startBookingNow: {
    fr: 'Parcourir les hébergements & cliniques',
    en: 'Browse Accommodations & Clinics',
    ar: 'تصفح أماكن الإقامة والعيادات',
  },

  // States & Offline Mode
  loadingTitle: {
    fr: 'Chargement des disponibilités...',
    en: 'Loading real-time availability...',
    ar: 'جارٍ جلب المواعيد المتاحة والغرف...',
  },
  offlineTitle: {
    fr: 'Mode Hors-Ligne (Simulé ou Réseau Déconnecté)',
    en: 'Offline Mode (Simulated or Network Disconnected)',
    ar: 'وضع العمل دون اتصال (محاكي أو الشبكة معطلة)',
  },
  offlineDesc: {
    fr: 'Les réservations locales sont enregistrées en mémoire sécurisée et synchronisées dès le rétablissement de la connexion.',
    en: 'Local reservations are stored in secure local state and will synchronize upon network restoration.',
    ar: 'يتم حفظ الحجوزات محلياً في الذاكرة الآمنة ومزامنتها فور عودة الاتصال بالإنترنت.',
  },
  simulateOfflineToggle: {
    fr: 'Simuler Mode Hors-ligne',
    en: 'Simulate Offline Mode',
    ar: 'محاكاة انقطاع الاتصال',
  },
  onlineRestored: {
    fr: 'Connexion réseau active',
    en: 'Active Network Connection',
    ar: 'الاتصال بالإنترنت نشط',
  },
  retryAction: {
    fr: 'Réessayer',
    en: 'Retry',
    ar: 'إعادة المحاولة',
  },

  // AGENTS.md Cockpit & Health Scorecard
  cockpitTitle: {
    fr: 'AGENTS.md Engineering Cockpit',
    en: 'AGENTS.md Engineering Cockpit',
    ar: 'لوحة قيادة معايير AGENTS.md',
  },
  healthScoreTitle: {
    fr: 'Score de Santé du Projet (docs/HEALTH.md)',
    en: 'Project Health Score (docs/HEALTH.md)',
    ar: 'مؤشر صحة المشروع (docs/HEALTH.md)',
  },
  healthScoreMax: {
    fr: 'sur 100 points',
    en: 'out of 100 points',
    ar: 'من أصل 100 نقطة',
  },
  categorySecurity: {
    fr: 'Sécurité & Gestion des Secrets (20 pts)',
    en: 'Security & Secrets Management (20 pts)',
    ar: 'الأمان وإدارة المفاتيح السرية (20 نقطة)',
  },
  categoryCICD: {
    fr: 'CI/CD & Builds Signés Android (20 pts)',
    en: 'CI/CD & Android Signed Builds (20 pts)',
    ar: 'التكامل المستمر وبناء أندرويد الموقع (20 نقطة)',
  },
  categoryCompliance: {
    fr: 'Conformité Google Play & Légale (15 pts)',
    en: 'Google Play & Legal Compliance (15 pts)',
    ar: 'الامتثال لمتجر جوجل بلاي والسياسات (15 نقطة)',
  },
  categoryI18n: {
    fr: 'i18n & Parité RTL Arabe (10 pts)',
    en: 'i18n & Arabic RTL Parity (10 pts)',
    ar: 'تعدد اللغات والمطابقة باللغة العربية (10 نقاط)',
  },
  categoryResponsive: {
    fr: 'Responsive & Accessibilité WCAG (10 pts)',
    en: 'Responsive & WCAG Accessibility (10 pts)',
    ar: 'التوافق مع الشاشات وسهولة الوصول (10 نقاط)',
  },
  categoryPerformance: {
    fr: 'Performance & R8 Minification (10 pts)',
    en: 'Performance & R8 Minification (10 pts)',
    ar: 'الأداء والضغط R8 وميزانية السرعة (10 نقاط)',
  },
  categoryTests: {
    fr: 'Tests & Matrice Appareils (10 pts)',
    en: 'Tests & Multi-Device Matrix (10 pts)',
    ar: 'الاختبارات ومصفوفة الأجهزة (10 نقاط)',
  },
  categoryDocs: {
    fr: 'Documentation & Traçabilité (5 pts)',
    en: 'Documentation & Traceability (5 pts)',
    ar: 'التوثيق الشامل ومتابعة التغييرات (5 نقاط)',
  },
  releaseTrackSimulation: {
    fr: 'Contrôle des Pistes Google Play (Appendix C)',
    en: 'Google Play Tracks Control (Appendix C)',
    ar: 'إدارة مسارات الإطلاق في Google Play',
  },
  stagedRollout: {
    fr: 'Déploiement progressif (Staged Rollout)',
    en: 'Staged Rollout Percentage',
    ar: 'نسبة الإطلاق التدريجي',
  },
  verifySha256: {
    fr: 'Vérifier SHA-256 APK & AAB',
    en: 'Verify APK & AAB SHA-256 Digest',
    ar: 'مطابقة بصمة SHA-256 للتطبيق والحزمة',
  },
  downloadAgentsMd: {
    fr: 'Télécharger AGENTS.md',
    en: 'Download AGENTS.md',
    ar: 'تحميل ملف AGENTS.md',
  },
  downloadWorkflow: {
    fr: 'Télécharger ci-release.yml',
    en: 'Download ci-release.yml',
    ar: 'تحميل ملف ci-release.yml',
  },
  downloadBootstrapScript: {
    fr: 'Télécharger bootstrap-secrets.sh',
    en: 'Download bootstrap-secrets.sh',
    ar: 'تحميل ملف bootstrap-secrets.sh',
  },

  // Legal & In-App Account Deletion
  legalTitle: {
    fr: 'Centre de Confidentialité & Gestion de Compte',
    en: 'Privacy & Account Management Center',
    ar: 'مركز الخصوصية وإدارة بيانات الحساب',
  },
  purgeLocalDataBtn: {
    fr: 'Effacer les données de cet appareil',
    en: 'Clear data on this device',
    ar: 'مسح بيانات هذا الجهاز',
  },
  deleteAccountWarning: {
    fr: 'Action irréversible : les réservations, paramètres, données proUSB et autres données stockées localement dans cette application seront supprimés. Cette purge locale ne supprime pas les données conservées par un service distant.',
    en: 'Irreversible action: bookings, settings, proUSB records and other data stored locally by this app will be erased. This local purge does not delete data held by a remote service.',
    ar: 'إجراء لا رجعة فيه: سيتم حذف الحجوزات والإعدادات وبيانات proUSB وجميع البيانات المخزنة محلياً في التطبيق. لا يؤدي هذا الحذف المحلي إلى حذف البيانات المحفوظة لدى خدمة بعيدة.',
  },
  deleteSuccessToast: {
    fr: 'Les données locales de cette application ont été supprimées avec succès.',
    en: 'This app’s local data has been successfully erased.',
    ar: 'تم حذف البيانات المحلية لهذا التطبيق بنجاح.',
  },
  deleteFailureToast: {
    fr: 'La suppression est incomplète. Certaines données locales n’ont pas pu être effacées. Réessayez ou contactez le support.',
    en: 'Deletion is incomplete. Some local data could not be erased. Please retry or contact support.',
    ar: 'لم تكتمل عملية الحذف. تعذر مسح بعض البيانات المحلية. يرجى المحاولة مجدداً أو الاتصال بالدعم.',
  },
  cashAmountInsufficient: {
    fr: 'Le montant reçu doit être au moins égal au total à encaisser.',
    en: 'The cash received must be at least the amount due.',
    ar: 'يجب أن يكون المبلغ النقدي المستلم مساوياً للمبلغ المستحق على الأقل.',
  },
  privacyPolicyExternal: {
    fr: 'Consulter la Politique de Confidentialité publique (/privacy/)',
    en: 'Read Public Privacy Policy (/privacy/)',
    ar: 'قراءة سياسة الخصوصية الرسمية للعموم (/privacy/)',
  },
  webDeletionPortalLink: {
    fr: 'Accéder au Portail Web de suppression (/delete-account/)',
    en: 'Visit Web Deletion Portal (/delete-account/)',
    ar: 'زيارة بوابة حذف الحساب عبر الويب (/delete-account/)',
  },

  // PMS Hotel Complex & Tasks Navigation
  navTasks: {
    fr: 'Tâches & Livraisons',
    en: 'Tasks & Deliveries',
    ar: 'المهام وتوصيل الغرف',
  },
  navStock: {
    fr: 'Stock & Consommables',
    en: 'Stock & Amenities',
    ar: 'المخزون والمستلزمات',
  },
  navPricing: {
    fr: 'Tarifs par Date (Yield)',
    en: 'Dynamic Rates (Yield)',
    ar: 'الأسعار حسب التاريخ',
  },
  filterEstablishment: {
    fr: 'Établissement / Complexe',
    en: 'Property / Complex',
    ar: 'المجمع الفندقي',
  },
  allEstablishments: {
    fr: 'Tous les complexes',
    en: 'All Complexes',
    ar: 'جميع المجمعات',
  },
  kpiOccupancyToday: {
    fr: 'Taux d’occupation',
    en: 'Occupancy Rate',
    ar: 'نسبة الإشغال',
  },
  kpiArrivalsToday: {
    fr: 'Arrivées du jour',
    en: 'Arrivals Today',
    ar: 'وصولات اليوم',
  },
  kpiDeparturesToday: {
    fr: 'Départs du jour',
    en: 'Departures Today',
    ar: 'مغادرات اليوم',
  },
  kpiAvailableRooms: {
    fr: 'Chambres disponibles',
    en: 'Available Rooms',
    ar: 'غرف متاحة',
  },
  kpiRevPar: {
    fr: 'RevPAR hébergement',
    en: 'RevPAR (Room)',
    ar: 'الإيراد لكل غرفة متاحة',
  },
  kpiAdr: {
    fr: 'ADR (Prix moyen)',
    en: 'ADR (Average Rate)',
    ar: 'متوسط سعر الليلة',
  },
  mealPlanRoomOnly: {
    fr: 'Chambre seule',
    en: 'Room only',
    ar: 'غرفة بدون وجبات',
  },
  mealPlanBreakfast: {
    fr: 'Petit-déjeuner inclus',
    en: 'Breakfast included',
    ar: 'إفطار الصباح مشمول',
  },
  mealPlanHalfBoard: {
    fr: 'Demi-pension',
    en: 'Half-board',
    ar: 'إقامة مع نصف إعاشة',
  },
  mealPlanFullBoard: {
    fr: 'Pension complète',
    en: 'Full-board',
    ar: 'إقامة مع إعاشة كاملة',
  },
  navSpa: {
    fr: 'Spa & Espace Bien-Être',
    en: 'Spa & Wellness Centre',
    ar: 'السبا والعافية',
  },
  spaTitle: {
    fr: 'Spa, Thalasso & Centre Bien-Être',
    en: 'Spa & Wellness Centre',
    ar: 'السبا والمركز الصحي والعلاجي',
  },
  spaDesc: {
    fr: 'Gestion des soins, cabines de massages, hammam traditionnel et facturation sur chambre',
    en: 'Appointments, wellness cabins, hammam rituals and direct room folio billing',
    ar: 'إدارة الجلسات العلاجية، كبائن التدليك، الحمام التقليدي والفوترة المباشرة على الغرف',
  },
  chooseTheme: {
    fr: 'Thèmes & Palettes Visuelles',
    en: 'Themes & Visual Palettes',
    ar: 'السمات ولوحات الألوان',
  },
  themeSubtitle: {
    fr: "Personnalisez l'ambiance et les couleurs de votre établissement",
    en: 'Customize the visual atmosphere and colors of your property',
    ar: 'قم بتخصيص الطابع البصري وألوان منشأتك',
  },
  themeClassic: {
    fr: 'Ardoise Moderne (Défaut)',
    en: 'Modern Slate (Default)',
    ar: 'أردواز عصري (افتراضي)',
  },
  themeRoseGold: {
    fr: 'Luxe Rose & Sable Pêche',
    en: 'Rose Gold & Blush Luxury',
    ar: 'فخامة الورد والخوخ الرملي',
  },
  themeForestEmerald: {
    fr: 'Émeraude des Forêts & Menthe',
    en: 'Alpine Emerald & Mint',
    ar: 'زمرد الغابة ورغوة النعناع',
  },
  themeOliveCoral: {
    fr: 'Olive & Corail Couchant',
    en: 'Olive Moss & Sunset Coral',
    ar: 'زيتوني طبيعي ومرجان الغروب',
  },
  themeMidnightSand: {
    fr: 'Marine Profonde & Sable Chaud',
    en: 'Midnight Navy & Warm Sand',
    ar: 'أزرق كحلي ورمل الصحراء الدافئ',
  },
  themeCrimsonEclipse: {
    fr: 'Éclipse Cramoisie & Anthracite',
    en: 'Crimson Eclipse & Charcoal',
    ar: 'كسوف قرمزي وفحم ليلي',
  },
  themeAmberCharcoal: {
    fr: 'Ambre & Anthracite Chaud',
    en: 'Marigold Amber & Charcoal',
    ar: 'عنبر دافئ وفحم أنيق',
  },
  themeOasisNoor: {
    fr: 'Oasis Noor (Émeraude & Or)',
    en: 'Oasis Noor (Emerald & Gold)',
    ar: 'واحة نور (زمرد ملكي وذهب)',
  },
  themeTwinkleIndigo: {
    fr: 'Nuit Indigo & Caramel',
    en: 'Twinkle Indigo & Warm Caramel',
    ar: 'ليل نيلي وكراميل دافئ',
  },
  themeModeLabel: {
    fr: "Mode d'affichage",
    en: 'Display mode',
    ar: 'وضع العرض',
  },
  themeModeLight: {
    fr: 'Mode Clair',
    en: 'Light Mode',
    ar: 'الوضع النهاري',
  },
  themeModeDark: {
    fr: 'Mode Sombre',
    en: 'Dark Mode',
    ar: 'الوضع الليلي',
  },
  activeThemeBadge: {
    fr: 'Actif',
    en: 'Active',
    ar: 'مفعل',
  },
  applyThemeButton: {
    fr: 'Appliquer ce thème',
    en: 'Apply this theme',
    ar: 'تطبيق هذا المظهر',
  },
  resetToDefault: {
    fr: 'Rétablir par défaut',
    en: 'Reset to Default',
    ar: 'استعادة الإعدادات الافتراضية',
  },
  resetToDefaultSubtitle: {
    fr: 'Revenir au thème du navigateur et aux couleurs standard',
    en: "Revert to browser's color scheme and standard palette",
    ar: 'الرجوع إلى سمة المتصفح ولوحة الألوان القياسية',
  },
  resetSuccess: {
    fr: 'Réinitialisé aux réglages du navigateur',
    en: 'Reset to browser settings',
    ar: 'تمت الاستعادة لإعدادات المتصفح',
  },
  sidebarCollapse: {
    fr: 'Réduire le menu',
    en: 'Collapse sidebar',
    ar: 'طي القائمة',
  },
  sidebarExpand: {
    fr: 'Agrandir le menu',
    en: 'Expand sidebar',
    ar: 'توسيع القائمة',
  },

  // Gantt Timeline & Room Controls
  ganttBackTwoDays: {
    fr: 'Reculer de 2 jours',
    en: 'Go back 2 days',
    ar: 'الرجوع يومين للخلف',
  },
  ganttForwardTwoDays: {
    fr: 'Avancer de 2 jours',
    en: 'Go forward 2 days',
    ar: 'التقدم يومين للأمام',
  },
  ganttToday: {
    fr: "Aujourd'hui",
    en: 'Today',
    ar: 'اليوم',
  },
  ganttDatePick: {
    fr: 'Aller directement à une date',
    en: 'Jump directly to date',
    ar: 'الانتقال المباشر إلى تاريخ',
  },
  ganttDensityMini: {
    fr: 'Mini',
    en: 'Mini',
    ar: 'مصغر',
  },
  ganttDensityCompact: {
    fr: 'Compact',
    en: 'Compact',
    ar: 'مدمج',
  },
  ganttDensityFull: {
    fr: 'Complet',
    en: 'Full',
    ar: 'كامل',
  },
  ganttZoomNarrow: {
    fr: 'Étroit',
    en: 'Narrow',
    ar: 'ضيق',
  },
  ganttZoomNormal: {
    fr: 'Normal',
    en: 'Normal',
    ar: 'عادي',
  },
  ganttViewDay: {
    fr: 'Jour',
    en: 'Day',
    ar: 'يوم',
  },
  ganttViewWeek: {
    fr: 'Semaine',
    en: 'Week',
    ar: 'أسبوع',
  },
  ganttViewMonth: {
    fr: 'Mois',
    en: 'Month',
    ar: 'شهر',
  },
  ganttZoomGroupLabel: {
    fr: 'Échelle du planning',
    en: 'Timeline scale',
    ar: 'مقياس المخطط',
  },
  ganttZoomSliderLabel: {
    fr: 'Curseur de zoom du planning',
    en: 'Timeline zoom slider',
    ar: 'شريط تكبير المخطط',
  },
  ganttZoomOut: {
    fr: 'Dézoomer (vue mensuelle)',
    en: 'Zoom out (monthly view)',
    ar: 'تصغير (عرض شهري)',
  },
  ganttZoomIn: {
    fr: 'Zoomer (vue journalière)',
    en: 'Zoom in (daily view)',
    ar: 'تكبير (عرض يومي)',
  },
  ganttAvailHelp: {
    fr: 'Dispo',
    en: 'Avail.',
    ar: 'التوفر',
  },
  ganttExpandFloors: {
    fr: 'Déplier étages',
    en: 'Expand floors',
    ar: 'توسيع الطوابق',
  },
  ganttCollapseFloors: {
    fr: 'Replier étages',
    en: 'Collapse floors',
    ar: 'طي الطوابق',
  },
  ganttResourceColTitle: {
    fr: 'Chambres & Suites',
    en: 'Rooms & Suites',
    ar: 'الغرف والأجنحة',
  },
  ganttResortResourceColTitle: {
    fr: 'Villas, Bungalows & Suites',
    en: 'Villas, Bungalows & Suites',
    ar: 'فلل وشاليهات المنتجع',
  },
  ganttAccommodations: {
    fr: 'Hébergements',
    en: 'Accommodations',
    ar: 'أماكن الإقامة',
  },
  ganttFloor: {
    fr: 'Étage {floor}',
    en: 'Floor {floor}',
    ar: 'الطابق {floor}',
  },
  ganttRoom: {
    fr: 'Chambre',
    en: 'Room',
    ar: 'غرفة',
  },
  ganttStatusClean: {
    fr: 'Propre',
    en: 'Clean',
    ar: 'جاهزة ونظيفة',
  },
  ganttStatusCleaning: {
    fr: 'En cours de nettoyage',
    en: 'Cleaning in progress',
    ar: 'قيد التنظيف',
  },
  ganttStatusDirty: {
    fr: 'À nettoyer',
    en: 'Needs cleaning',
    ar: 'تحتاج تنظيف',
  },
  ganttStatusOutOfOrder: {
    fr: 'HORS SERVICE (HS)',
    en: 'OUT OF ORDER',
    ar: 'خارج الخدمة',
  },
  ganttTenant: {
    fr: 'Locataire :',
    en: 'Guest:',
    ar: 'النزيل:',
  },
  ganttOccupants: {
    fr: 'Occupants :',
    en: 'Occupants:',
    ar: 'عدد النزلاء:',
  },
  ganttDates: {
    fr: 'Dates :',
    en: 'Dates:',
    ar: 'التواريخ:',
  },
  ganttPayment: {
    fr: 'Règlement :',
    en: 'Payment:',
    ar: 'المبلغ:',
  },
  ganttOpenBooking: {
    fr: 'Fiche & Police',
    en: 'Guest Folio',
    ar: 'بطاقة الحجز والشرطة',
  },
  ganttExportIcs: {
    fr: 'Exporter .ICS',
    en: 'Export .ICS',
    ar: 'تصدير إلى التقويم (.ICS)',
  },
  ganttCheckInLabel: {
    fr: 'Arrivée :',
    en: 'Check-in:',
    ar: 'الوصول:',
  },
  ganttCheckOutLabel: {
    fr: 'Départ :',
    en: 'Check-out:',
    ar: 'المغادرة:',
  },
  ganttRoomOccupants: {
    fr: 'Occupants chambre :',
    en: 'Room occupants:',
    ar: 'نزلاء الغرفة:',
  },
  ganttOpenFullBooking: {
    fr: 'Ouvrir la Fiche Réservation',
    en: 'Open Booking Folio',
    ar: 'فتح بطاقة الحجز',
  },
  ganttScrollDragTip: {
    fr: 'Maintenir le clic et glisser pour faire défiler le calendrier',
    en: 'Click and drag to scroll timeline',
    ar: 'اضغط مع الاستمرار واسحب لتمرير التقويم',
  },
  ganttCenterToday: {
    fr: 'Centrer la vue sur Aujourd’hui',
    en: 'Center view on Today',
    ar: 'الانتقال إلى اليوم',
  },
  ganttSharedRoomBadge: {
    fr: 'Chambre partagée / Multiple occupants',
    en: 'Shared room / Multiple guests',
    ar: 'غرفة مشتركة / نزلاء متعددون',
  },

  // Annulation / révocation de cartes proUSB par type
  revokeCardsTitle: {
    fr: 'Annuler / Révoquer les Cartes par Type',
    en: 'Cancel / Revoke Cards by Type',
    ar: 'إلغاء / إلغاء تنشيط البطاقات حسب النوع',
  },
  revokeCardsDesc: {
    fr: 'Rend inutilisables dans les serrures toutes les cartes actives d’un type donné. L’historique local est conservé.',
    en: 'Makes all active cards of a given type unusable in locks. Local history is preserved.',
    ar: 'يجعل جميع البطاقات النشطة من نوع معين غير صالحة للاستخدام في الأقفال. يتم الاحتفاظ بالسجل المحلي.',
  },
  revokeTypeMaster: {
    fr: 'Cartes Maître (Master)',
    en: 'Master Cards',
    ar: 'بطاقات الماستر',
  },
  revokeTypeBuilding: {
    fr: 'Cartes Bâtiment (Building)',
    en: 'Building Cards',
    ar: 'بطاقات المباني',
  },
  revokeTypeFloor: {
    fr: 'Cartes Étage (Floor)',
    en: 'Floor Cards',
    ar: 'بطاقات الطوابق',
  },
  revokeTypeGuest: {
    fr: 'Cartes Client (Guest)',
    en: 'Guest Cards',
    ar: 'بطاقات النزلاء',
  },
  revokeTypeEmergency: {
    fr: 'Cartes Urgence (Emergency)',
    en: 'Emergency Cards',
    ar: 'بطاقات الطوارئ',
  },
  revokeTypeGroup: {
    fr: 'Cartes Groupe (Group)',
    en: 'Group Cards',
    ar: 'بطاقات المجموعات',
  },
  revokeTypeSpecial: {
    fr: 'Cartes Spéciales (Special)',
    en: 'Special Cards',
    ar: 'البطاقات الخاصة',
  },
  revokeTypeLimit: {
    fr: 'Cartes Limite (Limit)',
    en: 'Limit Cards',
    ar: 'بطاقات التقييد',
  },
  revokeTypeCheckout: {
    fr: 'Cartes Check-Out',
    en: 'Check-Out Cards',
    ar: 'بطاقات المغادرة',
  },
  revokeAllService: {
    fr: 'Toutes les Cartes de Service',
    en: 'All Service Cards',
    ar: 'جميع بطاقات الخدمة',
  },
  revokeConfirmPrompt: {
    fr: 'Confirmez-vous la révocation de toutes les cartes actives de type "{type}" ? Elles ne pourront plus ouvrir les serrures.',
    en: 'Confirm revocation of all active cards of type "{type}"? They will no longer be able to open locks.',
    ar: 'هل ترغب في إلغاء تنشيط جميع البطاقات النشطة من نوع "{type}"؟ لن تتمكن بعد الآن من فتح الأقفال.',
  },
  revokeAllConfirmPrompt: {
    fr: 'Confirmez-vous la révocation de toutes les cartes de service actives ? Les cartes système (mise en service) sont conservées.',
    en: 'Confirm revocation of all active service cards? System cards (commissioning) are preserved.',
    ar: 'هل ترغب في إلغاء تنشيط جميع بطاقات الخدمة النشطة؟ بطاقات النظام (التشغيل) تُحفظ.',
  },
  revokeSuccess: {
    fr: '{count} carte(s) de type "{type}" révoquée(s) avec succès.',
    en: '{count} card(s) of type "{type}" revoked successfully.',
    ar: 'تم إلغاء تنشيط {count} بطاقة(بطاقات) من نوع "{type}" بنجاح.',
  },
  revokeAllSuccess: {
    fr: '{count} carte(s) de service révoquée(s) avec succès.',
    en: '{count} service card(s) revoked successfully.',
    ar: 'تم إلغاء تنشيط {count} بطاقة(بطاقات) خدمة بنجاح.',
  },
  revokeNoneActive: {
    fr: 'Aucune carte active de ce type à révoquer.',
    en: 'No active cards of this type to revoke.',
    ar: 'لا توجد بطاقات نشطة من هذا النوع لإلغاء تنشيطها.',
  },
  cardStatusRevoked: {
    fr: 'Révoquée',
    en: 'Revoked',
    ar: 'ملغاة',
  },
  cardStatusActive: {
    fr: 'Active',
    en: 'Active',
    ar: 'نشطة',
  },
  // proUSB — onglets « USB Reader » et « USBPro »
  proUsbTabReader: {
    fr: '6. Lecteur USB',
    en: '6. USB Reader',
    ar: '6. قارئ USB',
  },
  proUsbTabReaderShort: {
    fr: 'Lecteur',
    en: 'Reader',
    ar: 'قارئ',
  },
  proUsbTabUsbpro: {
    fr: '7. USBPro',
    en: '7. USBPro',
    ar: '7. USBPro',
  },
  proUsbTabUsbproShort: {
    fr: 'USBPro',
    en: 'USBPro',
    ar: 'USBPro',
  },
  proUsbReaderTitle: {
    fr: 'Lecteur USB — détection & lecture de carte',
    en: 'USB Reader — detection & card read',
    ar: 'قارئ USB — الكشف عن البطاقة وقراءتها',
  },
  proUsbReaderSubtitle: {
    fr: 'Autorisation WebHID, identité de l’encodeur et lecture brute de la carte posée sur le lecteur.',
    en: 'WebHID permission, encoder identity and raw read of the card placed on the reader.',
    ar: 'إذن WebHID وهوية المُرمِّز والقراءة الخام للبطاقة الموضوعة على القارئ.',
  },
  proUsbReaderIdentity: {
    fr: 'Identité du lecteur',
    en: 'Reader identity',
    ar: 'هوية القارئ',
  },
  proUsbReaderLabel: {
    fr: 'Libellé lecteur',
    en: 'Reader label',
    ar: 'tasmia al-qari',
  },
  proUsbConnect: {
    fr: 'Connecter l’encodeur USB (WebHID)',
    en: 'Connect the USB encoder (WebHID)',
    ar: 'توصيل مُرمِّز USB (WebHID)',
  },
  proUsbDisconnect: {
    fr: 'Déconnecter',
    en: 'Disconnect',
    ar: 'قطع الاتصال',
  },
  proUsbStatusConnected: {
    fr: 'Connecté',
    en: 'Connected',
    ar: 'متصل',
  },
  proUsbStatusDisconnected: {
    fr: 'Déconnecté',
    en: 'Disconnected',
    ar: 'غير متصل',
  },
  proUsbStatusUnsupported: {
    fr: 'WebHID indisponible : ce navigateur ne prend pas en charge l’API WebHID (Chrome, Edge ou Opera requis).',
    en: 'WebHID unavailable: this browser does not support the WebHID API (Chrome, Edge or Opera required).',
    ar: 'WebHID غير متاح: هذا المتصفح لا يدعم واجهة WebHID (يلزم Chrome أو Edge أو Opera).',
  },
  proUsbEncoderNo: {
    fr: 'N° encodeur',
    en: 'Encoder no.',
    ar: 'رقم المُرمِّز',
  },
  proUsbMachineCode: {
    fr: 'Code machine',
    en: 'Machine code',
    ar: 'رمز الجهاز',
  },
  proUsbIdentify: {
    fr: 'Lire le n° de lecteur (IniCard)',
    en: 'Read the reader number (IniCard)',
    ar: 'قراءة رقم القارئ (IniCard)',
  },
  proUsbIdentifying: {
    fr: 'Identification…',
    en: 'Identifying…',
    ar: 'جارٍ التحديد…',
  },
  proUsbReadCard: {
    fr: 'Lire la carte',
    en: 'Read the card',
    ar: 'قراءة البطاقة',
  },
  proUsbReading: {
    fr: 'Lecture en cours…',
    en: 'Reading…',
    ar: 'جارٍ القراءة…',
  },
  proUsbReadHint: {
    fr: 'Posez la carte à plat sur le lecteur, puis lancez la lecture (ReadCard 0xE4).',
    en: 'Place the card flat on the reader, then start the read (ReadCard 0xE4).',
    ar: 'ضع البطاقة مسطحة على القارئ ثم ابدأ القراءة (ReadCard 0xE4).',
  },
  proUsbCardDetected: {
    fr: 'Carte lue',
    en: 'Card read',
    ar: 'البطاقة المقروءة',
  },
  proUsbCardEmpty: {
    fr: 'Aucune carte lue pour le moment. Posez une carte sur le lecteur puis appuyez sur « Lire la carte ».',
    en: 'No card read yet. Place a card on the reader and press “Read the card”.',
    ar: 'لم تُقرأ أي بطاقة بعد. ضع بطاقة على القارئ ثم اضغط «قراءة البطاقة».',
  },
  proUsbCardType: {
    fr: 'Type',
    en: 'Type',
    ar: 'النوع',
  },
  proUsbSiteCode: {
    fr: 'Code site',
    en: 'Site code',
    ar: 'رمز الموقع',
  },
  proUsbRoomFloor: {
    fr: 'Chambre / étage',
    en: 'Room / floor',
    ar: 'الغرفة / الطابق',
  },
  proUsbRawHex: {
    fr: 'Trame (hex)',
    en: 'Frame (hex)',
    ar: 'الإطار (hex)',
  },
  proUsbCopyHex: {
    fr: 'Copier la trame',
    en: 'Copy frame',
    ar: 'نسخ الإطار',
  },
  proUsbCopied: {
    fr: 'Trame copiée',
    en: 'Frame copied',
    ar: 'تم نسخ الإطار',
  },
  proUsbOpenDetail: {
    fr: 'Voir le détail complet',
    en: 'Open full details',
    ar: 'عرض التفاصيل الكاملة',
  },
  proUsbProTitle: {
    fr: 'USBPro — écriture & vérification de carte',
    en: 'USBPro — card write & verification',
    ar: 'USBPro — كتابة البطاقة والتحقق منها',
  },
  proUsbProSubtitle: {
    fr: 'Chaîne reconstituée de CardLock.Exe : initializeUSB → ReadCard → IniCard/type → Write → relecture → Buzzer.',
    en: 'CardLock.Exe flow rebuilt: initializeUSB → ReadCard → IniCard/type → Write → re-read → Buzzer.',
    ar: 'تدفق CardLock.Exe المعاد بناؤه: initializeUSB → ReadCard → IniCard/type → Write → إعادة القراءة → Buzzer.',
  },
  proUsbFlowTitle: {
    fr: 'Chaîne d’opération',
    en: 'Operation chain',
    ar: 'سلسلة العمليات',
  },
  proUsbStepInit: {
    fr: 'initializeUSB — ouverture du port',
    en: 'initializeUSB — port open',
    ar: 'initializeUSB — فتح المنفذ',
  },
  proUsbStepRead: {
    fr: 'ReadCard — pré-lecture de la carte',
    en: 'ReadCard — card pre-read',
    ar: 'ReadCard — القراءة المسبقة للبطاقة',
  },
  proUsbStepType: {
    fr: 'IniCard / type — famille de carte résolue',
    en: 'IniCard / type — card family resolved',
    ar: 'IniCard / type — تحديد عائلة البطاقة',
  },
  proUsbStepWrite: {
    fr: 'WriteCard — écriture de la trame',
    en: 'WriteCard — frame written',
    ar: 'WriteCard — كتابة الإطار',
  },
  proUsbStepVerify: {
    fr: 'Relecture — vérification après écriture',
    en: 'Re-read — post-write verification',
    ar: 'إعادة القراءة — التحقق بعد الكتابة',
  },
  proUsbStepBuzzer: {
    fr: 'Buzzer — bip de confirmation',
    en: 'Buzzer — confirmation beep',
    ar: 'Buzzer — نغمة التأكيد',
  },
  proUsbStepOk: {
    fr: 'OK',
    en: 'OK',
    ar: 'حسنًا',
  },
  proUsbStepPending: {
    fr: 'En attente',
    en: 'Pending',
    ar: 'في الانتظار',
  },
  proUsbStepError: {
    fr: 'Erreur',
    en: 'Error',
    ar: 'خطأ',
  },
  proUsbActionsTitle: {
    fr: 'Actions USBPro',
    en: 'USBPro actions',
    ar: 'إجراءات USBPro',
  },
  proUsbInitUsb: {
    fr: 'Initialiser USB',
    en: 'Initialize USB',
    ar: 'تهيئة USB',
  },
  proUsbPreRead: {
    fr: 'Pré-lire la carte',
    en: 'Pre-read the card',
    ar: 'القراءة المسبقة للبطاقة',
  },
  proUsbBuzzerTest: {
    fr: 'Tester le bip (Buzzer)',
    en: 'Test the beep (Buzzer)',
    ar: 'اختبار النغمة (Buzzer)',
  },
  proUsbLastWrite: {
    fr: 'Dernière écriture vérifiée',
    en: 'Last verified write',
    ar: 'آخر كتابة مُتحقَّق منها',
  },
  proUsbNoWrite: {
    fr: 'Aucune carte encodée depuis l’ouverture de la session.',
    en: 'No card encoded since the session started.',
    ar: 'لم تُرمَّز أي بطاقة منذ بداية الجلسة.',
  },
  proUsbGoReception: {
    fr: 'Encoder une carte client',
    en: 'Encode a guest card',
    ar: 'ترميز بطاقة نزيل',
  },
  proUsbGoStaff: {
    fr: 'Encoder une carte de service',
    en: 'Encode a staff card',
    ar: 'ترميز بطاقة خدمة',
  },
  proUsbGoCommissioning: {
    fr: 'Mise en service d’une serrure',
    en: 'Commission a lock',
    ar: 'تهيئة قفل',
  },
  proUsbErrorsTitle: {
    fr: 'Codes d’erreur CardLock',
    en: 'CardLock error codes',
    ar: 'رموز أخطاء CardLock',
  },
  proUsbErrOpenUsb: {
    fr: 'E0029 / ErrOpenUSB — initializeUSB() a échoué : lecteur absent ou port USB occupé.',
    en: 'E0029 / ErrOpenUSB — initializeUSB() failed: reader missing or USB port busy.',
    ar: 'E0029 / ErrOpenUSB — فشل initializeUSB(): القارئ مفقود أو منفذ USB مشغول.',
  },
  proUsbErrNoUsb: {
    fr: 'ErrNoUSB — aucun périphérique USB de type lecteur détecté par le système.',
    en: 'ErrNoUSB — no reader-type USB device detected by the system.',
    ar: 'ErrNoUSB — لم يكتشف النظام أي جهاز USB من نوع قارئ.',
  },
  proUsbErrReadCard: {
    fr: 'E0031 / ErrReadCard — ReadCard() sans réponse de l’encodeur (carte absente ou mal posée).',
    en: 'E0031 / ErrReadCard — ReadCard() got no answer from the encoder (card missing or misplaced).',
    ar: 'E0031 / ErrReadCard — لم يصل رد من المُرمِّز (البطاقة مفقودة أو موضوعة بشكل خاطئ).',
  },
  proUsbErrWriteCard: {
    fr: 'ErrWriteCard — l’écriture radiofréquence de la trame a échoué.',
    en: 'ErrWriteCard — the RF write of the frame failed.',
    ar: 'ErrWriteCard — فشلت الكتابة اللاسلكية للإطار.',
  },
  proUsbErrVerify: {
    fr: 'E0038 — la relecture de vérification ne correspond pas à la trame écrite.',
    en: 'E0038 — the verification re-read does not match the written frame.',
    ar: 'E0038 — لا تطابق إعادة القراءة الإطار المكتوب.',
  },
  proUsbErrNoProMode: {
    fr: 'E0035 — IniUsbPro() n’a pas activé le mode Pro : le bip de confirmation est désactivé.',
    en: 'E0035 — IniUsbPro() did not enable Pro mode: the confirmation beep is disabled.',
    ar: 'E0035 — لم يُفعّل IniUsbPro() وضع Pro: نغمة التأكيد معطّلة.',
  },
  proUsbMapTitle: {
    fr: 'Correspondance CardLock → Appointment',
    en: 'CardLock → Appointment mapping',
    ar: 'مطابقة CardLock → Appointment',
  },
  proUsbMapColFunc: {
    fr: 'Fonction d’origine',
    en: 'Original function',
    ar: 'الدالة الأصلية',
  },
  proUsbMapColFrame: {
    fr: 'Équivalent WebHID',
    en: 'WebHID equivalent',
    ar: 'مكافئ WebHID',
  },
  // Establishment Setup — Cloud Configuration & Recovery
  setupTabCloudsShort: {
    fr: '6. Clouds',
    en: '6. Clouds',
    ar: '6. السحابة',
  },
  setupTabCloudsFull: {
    fr: '6. Configuration des Clouds',
    en: '6. Cloud Configuration',
    ar: '6. إعدادات السحابة',
  },
  cloudConfigIntroTitle: {
    fr: 'Récupération automatique & passerelles Cloud',
    en: 'Automatic Recovery & Cloud Gateways',
    ar: 'الاسترداد التلقائي وبوابات السحابة',
  },
  cloudConfigIntroDesc: {
    fr: 'IndexedDB reste votre base locale prioritaire hors ligne. Dès qu’un workspace Supabase est connecté, vos modifications Outbox sont poussées automatiquement et les données distantes sont récupérées sans écraser vos saisies en attente.',
    en: 'IndexedDB remains your offline-first primary store. When a Supabase workspace is connected, local Outbox changes are pushed automatically and remote records are synced without overwriting pending edits.',
    ar: 'يبقى IndexedDB قاعدة البيانات المحلية الأساسية للعمل دون اتصال. عند اتصال مساحة عمل Supabase، تُرفع التعديلات المعلقة تلقائياً وتُسترد البيانات دون استبدال التعديلات غير المؤكدة.',
  },
  cloudDetectAndRecoverBtn: {
    fr: 'Forcer sync',
    en: 'Force sync',
    ar: 'مزامنة فورية',
  },
  cloudRecovering: {
    fr: 'Synchronisation Supabase…',
    en: 'Syncing with Supabase…',
    ar: 'جارٍ المزامنة مع Supabase…',
  },
  supabaseForceSyncBtn: {
    fr: 'Forcer sync',
    en: 'Force sync',
    ar: 'مزامنة فورية',
  },
  supabaseForceSyncFullBtn: {
    fr: 'Forcer la synchronisation',
    en: 'Force sync now',
    ar: 'مزامنة فورية الآن',
  },
  supabaseSyncing: {
    fr: 'Sync…',
    en: 'Syncing…',
    ar: 'مزامنة…',
  },
  supabaseStatusSynced: {
    fr: 'Synchronisé',
    en: 'Synced',
    ar: 'متزامن',
  },
  supabaseStatusPending: {
    fr: 'En attente ({count})',
    en: 'Pending ({count})',
    ar: 'قيد الانتظار ({count})',
  },
  supabaseStatusError: {
    fr: 'Erreur sync',
    en: 'Sync error',
    ar: 'خطأ مزامنة',
  },
  supabaseStatusNoWorkspace: {
    fr: 'Workspace requis',
    en: 'Workspace required',
    ar: 'مساحة عمل مطلوبة',
  },
  supabaseStatusAuthRequired: {
    fr: 'Connexion requise',
    en: 'Sign-in required',
    ar: 'يلزم تسجيل الدخول',
  },
  supabaseSyncSummary: {
    fr: 'Synchronisation vérifiée ({sources}) : {pushed} envoyé(s), {groups} groupe(s), {bookings} séjour(s), {tasks} tâche(s), {stock} article(s) synchronisé(s).',
    en: 'Verified sync ({sources}): {pushed} pushed, {groups} group(s), {bookings} booking(s), {tasks} task(s), {stock} stock item(s) synced.',
    ar: 'مزامنة مؤكدة ({sources}): تم إرسال {pushed}، {groups} مجموعة، {bookings} حجز، {tasks} مهمة، {stock} عنصر مخزون.',
  },
  supabaseSyncPendingRemain: {
    fr: '{pending} modification(s) restent en file Outbox.',
    en: '{pending} change(s) remain queued in Outbox.',
    ar: 'تبقى {pending} تعديلات في قائمة Outbox.',
  },
  supabaseLastSyncedAt: {
    fr: 'Dernière sync vérifiée : {time}',
    en: 'Last verified sync: {time}',
    ar: 'آخر مزامنة مؤكدة: {time}',
  },
  syncLogTitle: {
    fr: 'Journal de synchronisation',
    en: 'Sync log',
    ar: 'سجل المزامنة',
  },
  syncLogEmpty: {
    fr: 'Aucune ligne. Lancez une synchronisation pour voir le déroulement.',
    en: 'No lines yet. Start a sync to follow the progress.',
    ar: 'لا توجد أسطر بعد. ابدأ المزامنة لمتابعة التقدم.',
  },
  syncLogLevelInfo: { fr: 'INFO', en: 'INFO', ar: 'معلومة' },
  syncLogLevelSuccess: { fr: 'OK', en: 'OK', ar: 'تم' },
  syncLogLevelWarn: { fr: 'ATTN', en: 'WARN', ar: 'تنبيه' },
  syncLogLevelError: { fr: 'ERREUR', en: 'ERROR', ar: 'خطأ' },
  syncLogClearBtn: { fr: 'Effacer', en: 'Clear', ar: 'مسح' },
  syncLogRetryBtn: { fr: 'Relancer', en: 'Retry', ar: 'إعادة' },
  syncLogHideBtn: { fr: 'Masquer', en: 'Hide', ar: 'إخفاء' },
  syncLogShowBtn: { fr: 'Afficher le journal', en: 'Show log', ar: 'إظهار السجل' },
  syncLogSummary: {
    fr: '{pushed} envoyé(s) · {pulled} reçu(s) · {pending} en attente · {failed} en échec',
    en: '{pushed} pushed · {pulled} received · {pending} pending · {failed} failed',
    ar: '{pushed} تم إرسالها · {pulled} تم استلامها · {pending} قيد الانتظار · {failed} فشلت',
  },
  syncLogStarted: {
    fr: 'Synchronisation lancée…',
    en: 'Sync started…',
    ar: 'بدء المزامنة…',
  },
  syncLogForceStarted: {
    fr: 'Synchronisation forcée lancée…',
    en: 'Force sync started…',
    ar: 'بدء المزامنة الفورية…',
  },
  syncLogOutbox: {
    fr: '{count} modification(s) en file Outbox.',
    en: '{count} change(s) queued in Outbox.',
    ar: '{count} تعديلات في قائمة Outbox.',
  },
  syncLogBackfillSkipped: {
    fr: 'Backfill local différé : {detail}',
    en: 'Local backfill deferred: {detail}',
    ar: 'تم تأجيل التعبئة المحلية: {detail}',
  },
  syncLogBackfillDone: {
    fr: 'Backfill local mis en file : {detail}',
    en: 'Local backfill queued: {detail}',
    ar: 'تمت إضافة التعبئة المحلية إلى القائمة: {detail}',
  },
  syncLogBackfillFailed: {
    fr: 'Échec du backfill local : {detail}',
    en: 'Local backfill failed: {detail}',
    ar: 'فشلت التعبئة المحلية: {detail}',
  },
  syncLogPushing: {
    fr: 'Envoi de {entity} {id}…',
    en: 'Pushing {entity} {id}…',
    ar: 'إرسال {entity} {id}…',
  },
  syncLogPushed: {
    fr: '{entity} {id} envoyé et confirmé par le serveur.',
    en: '{entity} {id} pushed and acknowledged by the server.',
    ar: 'تم إرسال {entity} {id} وتأكيده من الخادم.',
  },
  syncLogPushFailed: {
    fr: 'Échec de l’envoi {entity} {id} : {detail}',
    en: 'Push failed for {entity} {id}: {detail}',
    ar: 'فشل إرسال {entity} {id}: {detail}',
  },
  syncLogPushDone: {
    fr: 'Envoi terminé : {pushed} envoyé(s), {failed} échec(s).',
    en: 'Push finished: {pushed} pushed, {failed} failed.',
    ar: 'اكتمل الرفع: {pushed} تم إرسالها، {failed} فشلت.',
  },
  syncLogPulling: {
    fr: 'Récupération de l’état Supabase…',
    en: 'Fetching Supabase state…',
    ar: 'جارٍ جلب حالة Supabase…',
  },
  syncLogPulled: {
    fr: 'Données distantes lues : {groups} groupe(s), {bookings} réservation(s), {tasks} tâche(s), {stock} article(s).',
    en: 'Remote data read: {groups} group(s), {bookings} booking(s), {tasks} task(s), {stock} stock item(s).',
    ar: 'تمت قراءة البيانات البعيدة: {groups} مجموعة، {bookings} حجز، {tasks} مهمة، {stock} عنصر مخزون.',
  },
  syncLogPullFailed: {
    fr: 'Récupération impossible : {detail}',
    en: 'Fetch failed: {detail}',
    ar: 'تعذّر الجلب: {detail}',
  },
  syncLogMerged: {
    fr: 'Fusion locale : {groups} groupe(s), {bookings} réservation(s) récupéré(s).',
    en: 'Local merge: {groups} group(s), {bookings} booking(s) recovered.',
    ar: 'دمج محلي: تم استرداد {groups} مجموعة، {bookings} حجز.',
  },
  syncLogVerifying: {
    fr: 'Vérification finale : {pending} en attente, {failed} en échec.',
    en: 'Final verification: {pending} pending, {failed} failed.',
    ar: 'تحقق أخير: {pending} قيد الانتظار، {failed} فشلت.',
  },
  syncLogSynced: {
    fr: 'Synchronisation vérifiée avec Supabase : {pushed} envoyé(s), {pulled} reçu(s).',
    en: 'Verified sync with Supabase: {pushed} pushed, {pulled} received.',
    ar: 'مزامنة مؤكدة مع Supabase: {pushed} تم إرسالها، {pulled} تم استلامها.',
  },
  syncLogPending: {
    fr: 'Pas encore synchronisé : {pending} en attente, {failed} en échec.',
    en: 'Not synced yet: {pending} pending, {failed} failed.',
    ar: 'لم تتم المزامنة بعد: {pending} قيد الانتظار، {failed} فشلت.',
  },
  syncLogNothingToSync: {
    fr: 'Aucune modification locale ou distante : synchronisation ignorée.',
    en: 'No local or remote changes: sync skipped.',
    ar: 'لا توجد تغييرات محلية أو عن بُعد: تم تخطي المزامنة.',
  },
  syncLogError: {
    fr: 'Erreur de synchronisation : {detail}',
    en: 'Sync error: {detail}',
    ar: 'خطأ المزامنة: {detail}',
  },
  cloudStatusConfigured: {
    fr: 'Configuré',
    en: 'Configured',
    ar: 'مُهيّأ',
  },
  cloudStatusNotConfigured: {
    fr: 'Non configuré',
    en: 'Not configured',
    ar: 'غير مُهيّأ',
  },
  cloudStatusOffline: {
    fr: 'Hors ligne (mode local)',
    en: 'Offline (local mode)',
    ar: 'غير متصل (الوضع المحلي)',
  },
  cloudRecoveryNone: {
    fr: 'Aucune nouvelle donnée distante trouvée (ou connexion requise). Les données locales restent intactes.',
    en: 'No new remote records found (or sign-in required). Local data remains intact.',
    ar: 'لم يتم العثور على سجلات جديدة (أو يلزم تسجيل الدخول). تبقى البيانات المحلية سليمة.',
  },
  cloudRecoverySummary: {
    fr: 'Récupération réussie ({sources}) : {groups} bâtiment(s)/groupe(s), {bookings} séjour(s), {tasks} tâche(s), {stock} article(s).',
    en: 'Recovery succeeded ({sources}): {groups} group(s), {bookings} booking(s), {tasks} task(s), {stock} stock item(s).',
    ar: 'تم الاسترداد بنجاح ({sources}): {groups} مجموعة/مبنى، {bookings} حجز، {tasks} مهمة، {stock} عنصر مخزون.',
  },
  cloudSupabaseTitle: {
    fr: 'Supabase Cloud (PostgreSQL & Auth RLS)',
    en: 'Supabase Cloud (PostgreSQL & Auth RLS)',
    ar: 'سحابة Supabase (PostgreSQL و RLS)',
  },
  cloudSupabaseUrlLabel: {
    fr: 'URL du projet Supabase',
    en: 'Supabase Project URL',
    ar: 'رابط مشروع Supabase',
  },
  cloudSupabaseKeyLabel: {
    fr: 'Clé Publique (Publishable Key)',
    en: 'Publishable Key (Client API Key)',
    ar: 'المفتاح العام (Publishable Key)',
  },
  cloudSupabaseAnonLabel: {
    fr: 'Legacy Anon Key (optionnel)',
    en: 'Legacy Anon Key (optional)',
    ar: 'مفتاح Anon القديم (اختياري)',
  },
  cloudSupabaseKeyHint: {
    fr: 'Utilisez uniquement la clé publique cliente (RLS). Ne saisissez jamais de clé service_role.',
    en: 'Use only the public client key (RLS). Never enter a service_role key.',
    ar: 'استخدم المفتاح العام للعميل فقط (RLS). لا تدخل أبداً مفتاح service_role.',
  },
  cloudTestConnection: {
    fr: 'Tester la connexion',
    en: 'Test connection',
    ar: 'اختبار الاتصال',
  },
  cloudSaveAndRecover: {
    fr: 'Enregistrer & synchroniser',
    en: 'Save & sync',
    ar: 'حفظ ومزامنة',
  },
  cloudResetDefault: {
    fr: 'Rétablir défaut',
    en: 'Reset default',
    ar: 'استعادة الافتراضي',
  },
  cloudNeonTitle: {
    fr: 'Neon / PostgreSQL Serveur',
    en: 'Neon / Server PostgreSQL',
    ar: 'خادم Neon / PostgreSQL',
  },
  cloudNeonDesc: {
    fr: 'Pour la sécurité des identifiants SQL, les connexions PostgreSQL directes (Neon / Cloud SQL) passent par le backend Node.js (DATABASE_URL) et ne sont jamais stockées en clair dans le navigateur.',
    en: 'To protect SQL credentials, direct PostgreSQL connections (Neon / Cloud SQL) run through the Node.js backend (DATABASE_URL) and are never stored in browser storage.',
    ar: 'لحماية بيانات اعتماد SQL، تمر اتصالات PostgreSQL المباشرة عبر خادم Node.js ولا تُخزّن أبداً في المتصفح.',
  },
  cloudShowSecret: {
    fr: 'Afficher',
    en: 'Show',
    ar: 'إظهار',
  },
  cloudHideSecret: {
    fr: 'Masquer',
    en: 'Hide',
    ar: 'إخفاء',
  },
  ganttSearchPlaceholder: {
    fr: 'Rechercher client, n° réservation ou chambre...',
    en: 'Search guest, reservation ID, or room...',
    ar: 'ابحث باسم النزيل أو رقم الحجز أو الغرفة...',
  },
  ganttSearchLabel: {
    fr: 'Rechercher une réservation dans le planning',
    en: 'Search bookings in timeline',
    ar: 'البحث عن الحجوزات في المخطط',
  },
  ganttSearchClear: {
    fr: 'Effacer la recherche',
    en: 'Clear search',
    ar: 'مسح البحث',
  },
  ganttSearchPrevMatch: {
    fr: 'Résultat précédent',
    en: 'Previous match',
    ar: 'النتيجة السابقة',
  },
  ganttSearchNextMatch: {
    fr: 'Résultat suivant',
    en: 'Next match',
    ar: 'النتيجة التالية',
  },
  ganttSearchNoBookings: {
    fr: 'Aucune réservation trouvée pour « {query} »',
    en: 'No booking found for “{query}”',
    ar: 'لم يتم العثور على حجز مطابق لـ «{query}»',
  },
  ganttSearchMatchesCount: {
    fr: '{count} réservation(s)',
    en: '{count} booking(s)',
    ar: '{count} حجز',
  },
  ganttQuickCreateLabel: {
    fr: 'Création rapide de réservation',
    en: 'Quick create booking',
    ar: 'إنشاء حجز سريع',
  },

  // Booking finder (global searchable reservation list)
  bookingFinderOpen: {
    fr: 'Rechercher une réservation',
    en: 'Find a booking',
    ar: 'البحث عن حجز',
  },
  bookingFinderTitle: {
    fr: 'Liste des réservations',
    en: 'Booking list',
    ar: 'قائمة الحجوزات',
  },
  bookingFinderSubtitle: {
    fr: 'Recherche instantanée dans tous les détails du locataire et de la chambre.',
    en: 'Instant search across every guest and room detail.',
    ar: 'بحث فوري في جميع بيانات النزيل والغرفة.',
  },
  bookingFinderSearchLabel: {
    fr: 'Rechercher (nom, téléphone, chambre, étage, identifiant…)',
    en: 'Search (name, phone, room, floor, ID…)',
    ar: 'بحث (الاسم، الهاتف، الغرفة، الطابق، المعرّف…)',
  },
  bookingFinderSearchPlaceholder: {
    fr: 'Ex. Amélie · 0550 · 101 · étage 2 · passeport',
    en: 'E.g. Amelie · 0550 · 101 · floor 2 · passport',
    ar: 'مثال: أميلي · 0550 · 101 · الطابق 2 · جواز السفر',
  },
  bookingFinderClearSearch: {
    fr: 'Effacer la recherche',
    en: 'Clear search',
    ar: 'مسح البحث',
  },
  bookingFinderStatus: {
    fr: 'Statut',
    en: 'Status',
    ar: 'الحالة',
  },
  bookingFinderPayment: {
    fr: 'Paiement',
    en: 'Payment',
    ar: 'الدفع',
  },
  bookingFinderPeriod: {
    fr: 'Période',
    en: 'Period',
    ar: 'الفترة',
  },
  bookingFinderSector: {
    fr: 'Secteur',
    en: 'Sector',
    ar: 'القطاع',
  },
  bookingFinderAll: {
    fr: 'Tous',
    en: 'All',
    ar: 'الكل',
  },
  bookingFinderPaid: {
    fr: 'Payé',
    en: 'Paid',
    ar: 'مدفوع',
  },
  bookingFinderPending: {
    fr: 'En attente',
    en: 'Pending',
    ar: 'قيد الانتظار',
  },
  bookingFinderPartial: {
    fr: 'Partiel',
    en: 'Partial',
    ar: 'جزئي',
  },
  bookingFinderCurrent: {
    fr: 'En cours',
    en: 'Current',
    ar: 'حالي',
  },
  bookingFinderUpcoming: {
    fr: 'À venir',
    en: 'Upcoming',
    ar: 'قادم',
  },
  bookingFinderPast: {
    fr: 'Passé',
    en: 'Past',
    ar: 'سابق',
  },
  bookingFinderResults: {
    fr: '{count} réservation(s) trouvée(s)',
    en: '{count} booking(s) found',
    ar: 'تم العثور على {count} حجز',
  },
  bookingFinderEmptyAll: {
    fr: 'Aucune réservation enregistrée pour le moment.',
    en: 'No booking has been recorded yet.',
    ar: 'لا توجد حجوزات مسجلة بعد.',
  },
  bookingFinderEmptyFiltered: {
    fr: 'Aucune réservation ne correspond à votre recherche ou à ces filtres.',
    en: 'No booking matches your search or these filters.',
    ar: 'لا يوجد حجز يطابق بحثك أو هذه المعايير.',
  },
  bookingFinderReset: {
    fr: 'Réinitialiser les filtres',
    en: 'Reset filters',
    ar: 'إعادة ضبط عوامل التصفية',
  },
  bookingFinderOpenBooking: {
    fr: 'Ouvrir cette réservation',
    en: 'Open this booking',
    ar: 'فتح هذا الحجز',
  },
  bookingFinderOffline: {
    fr: 'Mode hors ligne — recherche dans les données locales.',
    en: 'Offline — searching local data.',
    ar: 'وضع غير متصل — البحث في البيانات المحلية.',
  },
  bookingFinderTotal: {
    fr: 'Total',
    en: 'Total',
    ar: 'المجموع',
  },
  bookingInvalidDateRange: {
    fr: 'La date de fin doit être égale ou postérieure à la date de début.',
    en: 'The end date must be the same as or after the start date.',
    ar: 'يجب أن يكون تاريخ النهاية مساويًا أو لاحقًا لتاريخ البداية.',
  },

  // Detailed Event Log (Journal d'événements)
  navEventLog: {
    fr: "Journal d'événements",
    en: 'Event log',
    ar: 'سجل الأحداث',
  },
  eventLogTitle: {
    fr: 'Journal détaillé des événements',
    en: 'Detailed Event Log',
    ar: 'سجل الأحداث المفصل',
  },
  eventLogSubtitle: {
    fr: 'Traçabilité complète des réservations, paiements, ménage, tâches, stock, serrures proUSB et synchronisation.',
    en: 'Complete audit trail for bookings, payments, housekeeping, tasks, inventory, proUSB locks, and sync.',
    ar: 'تتبع شامل للحجوزات والمدفوعات والتدبير المنزلي والمهام والمخزون وأقفال proUSB والمزامنة.',
  },
  eventLogSearchPlaceholder: {
    fr: 'Rechercher client, chambre, opérateur, action ou ID…',
    en: 'Search guest, room, actor, action, or ID…',
    ar: 'ابحث باسم النزيل أو الغرفة أو المشغل أو الإجراء أو المعرّف…',
  },
  eventLogCategoryAll: {
    fr: 'Tous',
    en: 'All',
    ar: 'الكل',
  },
  eventLogCategoryBooking: {
    fr: 'Réservations',
    en: 'Bookings',
    ar: 'الحجوزات',
  },
  eventLogCategoryHousekeeping: {
    fr: 'Ménage',
    en: 'Housekeeping',
    ar: 'خدمة الغرف',
  },
  eventLogCategoryTask: {
    fr: 'Tâches',
    en: 'Tasks',
    ar: 'المهام',
  },
  eventLogCategoryStock: {
    fr: 'Stock',
    en: 'Inventory',
    ar: 'المخزون',
  },
  eventLogCategoryBilling: {
    fr: 'Facturation',
    en: 'Billing',
    ar: 'الفوترة',
  },
  eventLogCategoryLocks: {
    fr: 'Serrures',
    en: 'Locks',
    ar: 'الأقفال',
  },
  eventLogCategorySync: {
    fr: 'Sync',
    en: 'Sync',
    ar: 'المزامنة',
  },
  eventLogCategorySystem: {
    fr: 'Système',
    en: 'System',
    ar: 'النظام',
  },
  eventLogSeverityAll: {
    fr: 'Toutes sévérités',
    en: 'All severities',
    ar: 'كل المستويات',
  },
  eventLogSeverityInfo: {
    fr: 'Information',
    en: 'Info',
    ar: 'معلومة',
  },
  eventLogSeveritySuccess: {
    fr: 'Succès',
    en: 'Success',
    ar: 'نجاح',
  },
  eventLogSeverityWarn: {
    fr: 'Alerte',
    en: 'Warning',
    ar: 'تنبيه',
  },
  eventLogSeverityError: {
    fr: 'Erreur',
    en: 'Error',
    ar: 'خطأ',
  },
  eventLogTotalEvents: {
    fr: 'Événements affichés',
    en: 'Displayed events',
    ar: 'الأحداث المعروضة',
  },
  eventLogSuccessCount: {
    fr: 'Confirmés',
    en: 'Succeeded',
    ar: 'ناجحة',
  },
  eventLogWarnCount: {
    fr: 'Alertes / Refus',
    en: 'Warnings',
    ar: 'تنبيهات',
  },
  eventLogErrorCount: {
    fr: 'Erreurs',
    en: 'Errors',
    ar: 'أخطاء',
  },
  eventLogFromDate: {
    fr: 'Du',
    en: 'From',
    ar: 'من',
  },
  eventLogToDate: {
    fr: 'Au',
    en: 'To',
    ar: 'إلى',
  },
  eventLogQuickToday: {
    fr: "Aujourd'hui",
    en: 'Today',
    ar: 'اليوم',
  },
  eventLogQuick7Days: {
    fr: '7 jours',
    en: '7 days',
    ar: '7 أيام',
  },
  eventLogQuickAll: {
    fr: 'Tout',
    en: 'All',
    ar: 'الكل',
  },
  eventLogResetFilters: {
    fr: 'Réinitialiser',
    en: 'Reset',
    ar: 'إعادة ضبط',
  },
  eventLogExportCsv: {
    fr: 'Exporter CSV',
    en: 'Export CSV',
    ar: 'تصدير CSV',
  },
  eventLogExportJson: {
    fr: 'Exporter JSON',
    en: 'Export JSON',
    ar: 'تصدير JSON',
  },
  eventLogExportMenuBtn: {
    fr: 'Exporter le journal',
    en: 'Export log',
    ar: 'تصدير السجل',
  },
  eventLogExportPdf: {
    fr: 'Rapport PDF (.pdf)',
    en: 'PDF report (.pdf)',
    ar: 'تقرير PDF (.pdf)',
  },
  eventLogExportCsvItem: {
    fr: 'Tableur Excel (.csv)',
    en: 'Spreadsheet (.csv)',
    ar: 'جدول Excel (.csv)',
  },
  eventLogExportJsonItem: {
    fr: 'Archive structurée (.json)',
    en: 'Structured JSON (.json)',
    ar: 'بيانات منظمة (.json)',
  },
  eventLogExportTxtItem: {
    fr: 'Journal texte (.txt)',
    en: 'Text log (.txt)',
    ar: 'ملف نصي (.txt)',
  },
  eventLogPrint: {
    fr: 'Imprimer le journal',
    en: 'Print event log',
    ar: 'طباعة السجل',
  },
  eventLogExportSuccess: {
    fr: 'Export {format} généré ({count} événement(s)).',
    en: '{format} export generated ({count} event(s)).',
    ar: 'تم إنشاء تصدير {format} ({count} حدث).',
  },
  eventLogExportError: {
    fr: "Impossible de générer l'export {format}.",
    en: 'Unable to generate {format} export.',
    ar: 'تعذر إنشاء ملف {format}.',
  },
  eventLogPrintGeneratedAt: {
    fr: 'Généré le',
    en: 'Generated on',
    ar: 'تاريخ الإنشاء',
  },
  eventLogPrintFilters: {
    fr: 'Filtres actifs',
    en: 'Active filters',
    ar: 'عوامل التصفية النشطة',
  },
  eventLogPrintNoFilter: {
    fr: 'Aucun filtre (tous les événements)',
    en: 'No filter (all events)',
    ar: 'دون تصفية (جميع الأحداث)',
  },
  eventLogPrintPageNotice: {
    fr: 'Document d’audit horodaté — stockage local IndexedDB',
    en: 'Timestamped audit document — local IndexedDB storage',
    ar: 'وثيقة تدقيق مؤرخة — التخزين المحلي IndexedDB',
  },
  eventLogClearLocal: {
    fr: 'Vider le journal',
    en: 'Clear log',
    ar: 'مسح السجل',
  },
  eventLogClearConfirmTitle: {
    fr: 'Effacer les événements enregistrés en direct sur cet appareil ?',
    en: 'Clear live events stored on this device?',
    ar: 'هل تريد مسح الأحداث المسجلة محليًا على هذا الجهاز؟',
  },
  eventLogClearConfirmNote: {
    fr: 'Les réservations, factures et mouvements de stock restent intacts.',
    en: 'Bookings, invoices, and stock movements remain untouched.',
    ar: 'تبقى الحجوزات والفواتير وحركات المخزون سليمة.',
  },
  eventLogConfirmAction: {
    fr: 'Confirmer',
    en: 'Confirm',
    ar: 'تأكيد',
  },
  eventLogCancelAction: {
    fr: 'Annuler',
    en: 'Cancel',
    ar: 'إلغاء',
  },
  eventLogEmptyAll: {
    fr: 'Aucun événement enregistré pour le moment. Les actions sur les réservations, chambres, tâches, stock, serrures et sync apparaîtront ici.',
    en: 'No events recorded yet. Actions on bookings, rooms, tasks, inventory, locks, and sync will appear here.',
    ar: 'لا توجد أحداث مسجلة بعد. ستظهر هنا العمليات على الحجوزات والغرف والمهام والمخزون والأقفال والمزامنة.',
  },
  eventLogEmptyFiltered: {
    fr: 'Aucun événement ne correspond aux filtres actifs.',
    en: 'No events match the active filters.',
    ar: 'لا توجد أحداث تطابق معايير التصفية الحالية.',
  },
  eventLogSelectPrompt: {
    fr: 'Sélectionnez un événement pour inspecter tous ses détails.',
    en: 'Select an event to inspect all details.',
    ar: 'اختر حدثًا لعرض كامل تفاصيله.',
  },
  eventLogDetailHeading: {
    fr: "Détails de l'événement",
    en: 'Event details',
    ar: 'تفاصيل الحدث',
  },
  eventLogCloseDetail: {
    fr: 'Fermer',
    en: 'Close',
    ar: 'إغلاق',
  },
  eventLogTimestamp: {
    fr: 'Horodatage exact',
    en: 'Exact timestamp',
    ar: 'الطابع الزمني الدقيق',
  },
  eventLogActor: {
    fr: 'Opérateur',
    en: 'Actor',
    ar: 'المشغّل',
  },
  eventLogTarget: {
    fr: 'Cible',
    en: 'Target',
    ar: 'الهدف',
  },
  eventLogActionCode: {
    fr: 'Code action',
    en: 'Action key',
    ar: 'رمز الإجراء',
  },
  eventLogSourceLive: {
    fr: 'En direct',
    en: 'Live capture',
    ar: 'تسجيل مباشر',
  },
  eventLogSourceHistory: {
    fr: 'Historique',
    en: 'Derived history',
    ar: 'سجل مسترجع',
  },
  eventLogChangesHeading: {
    fr: 'Modifications détaillées',
    en: 'Detailed changes',
    ar: 'التغييرات التفصيلية',
  },
  eventLogField: {
    fr: 'Champ',
    en: 'Field',
    ar: 'الحقل',
  },
  eventLogBefore: {
    fr: 'Avant',
    en: 'Before',
    ar: 'قبل',
  },
  eventLogAfter: {
    fr: 'Après',
    en: 'After',
    ar: 'بعد',
  },
  eventLogMetadataHeading: {
    fr: 'Métadonnées techniques',
    en: 'Technical metadata',
    ar: 'البيانات الوصفية',
  },
  eventLogOpenBooking: {
    fr: 'Ouvrir la réservation',
    en: 'Open booking',
    ar: 'فتح الحجز',
  },
  eventLogBookingMissing: {
    fr: "Ce dossier n'est plus dans la liste locale actuelle.",
    en: 'This booking is no longer in the current local list.',
    ar: 'لم يعد هذا الحجز موجودًا في القائمة المحلية الحالية.',
  },
  eventLogLocalNotice: {
    fr: "Stockage local IndexedDB (jusqu'à 2 000 événements) · mode hors ligne pris en charge",
    en: 'Local IndexedDB storage (up to 2,000 events) · offline supported',
    ar: 'تخزين محلي عبر IndexedDB (حتى 2,000 حدث) · يدعم العمل دون اتصال',
  },
  eventLogChangesCount: {
    fr: '{count} modif.',
    en: '{count} change(s)',
    ar: '{count} تغيير',
  },
  eventLogFiltersToggle: {
    fr: 'Filtres',
    en: 'Filters',
    ar: 'التصفية',
  },
  eventLogSeverityLabel: {
    fr: 'Niveau',
    en: 'Severity',
    ar: 'المستوى',
  },
  eventLogDateRangeLabel: {
    fr: 'Période',
    en: 'Date range',
    ar: 'الفترة الزمنية',
  },
  eventLogTapToInspect: {
    fr: 'Voir le détail',
    en: 'View details',
    ar: 'عرض التفاصيل',
  },
  bookingOccupantsHeading: {
    fr: 'Identités & coordonnées de tous les occupants ({count})',
    en: 'Identities & contact details for all occupants ({count})',
    ar: 'هويات وبيانات الاتصال لجميع النزلاء ({count})',
  },
  bookingOccupantsRuleBanner: {
    fr: 'Réservation multi-personnes : renseignez l’identité et la pièce de chaque occupant, ainsi que le téléphone du titulaire principal (les coordonnées des accompagnants et les e-mails sont facultatifs).',
    en: 'Multi-person booking: complete identity and ID document for each occupant, plus the primary guest phone (companion contact details and emails are optional).',
    ar: 'حجز متعدد الأشخاص: أدخل هوية ووثيقة كل نزيل وهاتف النزيل الرئيسي (بيانات الاتصال للمرافقين والبريد الإلكتروني للجميع اختيارية).',
  },
  bookingOccupantsCompletionStatus: {
    fr: '{completed}/{total} renseigné(s)',
    en: '{completed}/{total} completed',
    ar: 'تم إكمال {completed}/{total}',
  },
  bookingOccupantPrimaryTag: {
    fr: 'Titulaire principal · synchronisé',
    en: 'Primary guest · synced',
    ar: 'النزيل الرئيسي · متزامن',
  },
  bookingOccupantAdultRole: {
    fr: 'Adulte #{index}',
    en: 'Adult #{index}',
    ar: 'بالغ #{index}',
  },
  bookingOccupantChildRole: {
    fr: 'Enfant #{index}',
    en: 'Child #{index}',
    ar: 'طفل #{index}',
  },
  bookingOccupantFullName: {
    fr: 'Nom & Prénom *',
    en: 'Full name *',
    ar: 'الاسم الكامل *',
  },
  bookingOccupantPhone: {
    fr: 'Téléphone *',
    en: 'Phone number *',
    ar: 'رقم الهاتف *',
  },
  bookingOccupantPhoneOptional: {
    fr: 'Téléphone (optionnel)',
    en: 'Phone number (optional)',
    ar: 'رقم الهاتف (اختياري)',
  },
  bookingOccupantEmail: {
    fr: 'Adresse e-mail (optionnel)',
    en: 'Email address (optional)',
    ar: 'البريد الإلكتروني (اختياري)',
  },
  bookingOccupantDocType: {
    fr: 'Type de pièce *',
    en: 'Document type *',
    ar: 'نوع الوثيقة *',
  },
  bookingOccupantDocNumber: {
    fr: 'Numéro de pièce *',
    en: 'Document number *',
    ar: 'رقم الوثيقة *',
  },
  bookingOccupantDocExpiry: {
    fr: 'Expiration (optionnel)',
    en: 'Expiry date (optional)',
    ar: 'تاريخ الانتهاء (اختياري)',
  },
  bookingOccupantCopyPrimaryContact: {
    fr: 'Reprendre tél. / e-mail du titulaire',
    en: 'Use primary guest contact',
    ar: 'استخدام هاتف وبريد النزيل الرئيسي',
  },
  bookingOccupantPrimaryContactHint: {
    fr: 'Renseigné ci-dessus et synchronisé automatiquement avec le titulaire.',
    en: 'Edited above and automatically synced with the primary guest.',
    ar: 'يتم تحريره أعلاه وتتم مزامنته تلقائياً مع النزيل الرئيسي.',
  },
  navRolesPermissions: {
    fr: 'Rôles & Permissions',
    en: 'Roles & Permissions',
    ar: 'الأدوار والصلاحيات',
  },
  rolesTitle: {
    fr: 'Gestion des Rôles & Accès Métiers',
    en: 'Role & Access Management',
    ar: 'إدارة الأدوار والصلاحيات الوظيفية',
  },
  rolesSubtitle: {
    fr: 'Créez des rôles sur mesure et choisissez précisément les onglets et options visibles pour chaque équipe.',
    en: 'Create custom roles and control the exact navigation tabs and options available to each team.',
    ar: 'أنشئ أدواراً مخصصة وحدد بدقة التبويبات والخيارات المتاحة لكل فريق عمل.',
  },
  rolesNewRoleBtn: {
    fr: 'Créer un rôle',
    en: 'Create role',
    ar: 'إنشاء دور جديد',
  },
  rolesEditRoleTitle: {
    fr: 'Modifier le rôle',
    en: 'Edit role',
    ar: 'تعديل الدور',
  },
  rolesCreateRoleTitle: {
    fr: 'Nouveau rôle hôtelier',
    en: 'New hotel role',
    ar: 'دور فندقي جديد',
  },
  rolesAllCategories: {
    fr: 'Tous les pôles',
    en: 'All departments',
    ar: 'كل الأقسام',
  },
  rolesSearchPlaceholder: {
    fr: 'Rechercher un rôle (ex: plombier, gouvernante, menuisier...)',
    en: 'Search role (e.g. plumber, housekeeper, carpenter...)',
    ar: 'ابحث عن دور (مثل: سباك، مشرف طوابق، نجار...)',
  },
  rolesActivateTest: {
    fr: 'Activer ce rôle',
    en: 'Switch to role',
    ar: 'تفعيل هذا الدور',
  },
  rolesActiveBadge: {
    fr: 'Rôle actif',
    en: 'Active role',
    ar: 'الدور النشط',
  },
  rolesCustomBadge: {
    fr: 'Personnalisé',
    en: 'Custom',
    ar: 'مخصص',
  },
  rolesBuiltInBadge: {
    fr: 'Intégré',
    en: 'Built-in',
    ar: 'افتراضي',
  },
  rolesTabsCountLabel: {
    fr: 'onglet(s) visible(s)',
    en: 'visible tab(s)',
    ar: 'تبويب مرئي',
  },
  rolesResetDefaults: {
    fr: 'Réinitialiser rôles intégrés',
    en: 'Reset built-in defaults',
    ar: 'استعادة الافتراضي',
  },

  deviceStatusMissing: { fr: 'Lecture seule · appareil non enregistré', en: 'Read-only · device not registered', ar: 'للقراءة فقط · الجهاز غير مسجل' },
  deviceStatusMultiPending: { fr: 'Lecture seule · liaison multi-poste non disponible', en: 'Read-only · multi-device link unavailable', ar: 'للقراءة فقط · ربط الأجهزة المتعددة غير متاح' },
  deviceStatusLoading: { fr: 'Vérification sécurisée en cours', en: 'Security verification in progress', ar: 'جارٍ التحقق الأمني' },
  deviceStatusRestricted: { fr: 'Lecture seule · autorisation à vérifier', en: 'Read-only · authorization check required', ar: 'للقراءة فقط · يجب التحقق من الصلاحية' },
  deviceSetupOpen: { fr: 'Configurer', en: 'Configure', ar: 'إعداد' },
  deviceSetupTitle: { fr: 'Configuration des appareils', en: 'Device setup', ar: 'إعداد الأجهزة' },
  deviceSetupIntro: { fr: 'Choisissez le mode de déploiement de cet établissement.', en: 'Choose the deployment mode for this establishment.', ar: 'اختر وضع تشغيل هذه المنشأة.' },
  deviceSetupClose: { fr: 'Fermer la configuration', en: 'Close setup', ar: 'إغلاق الإعداد' },
  deviceSingleTitle: { fr: 'Mono-poste', en: 'Single device', ar: 'جهاز واحد' },
  deviceSingleDescription: { fr: 'Un seul appareil autorisé pour cet établissement.', en: 'One authorized device for this establishment.', ar: 'جهاز واحد مصرح به لهذه المنشأة.' },
  deviceSingleDetails: { fr: 'Le propriétaire authentifié du workspace peut enregistrer cet appareil comme unique poste. Cette configuration autorise les opérations locales sur cet appareil uniquement.', en: 'The authenticated workspace owner can register this device as the only workstation. This enables local operations on this device only.', ar: 'يمكن لمالك مساحة العمل المصادق عليه تسجيل هذا الجهاز كمحطة وحيدة. يتيح ذلك العمليات المحلية على هذا الجهاز فقط.' },
  deviceSingleConfirm: { fr: 'Enregistrer cet appareil', en: 'Register this device', ar: 'تسجيل هذا الجهاز' },
  deviceSetupWorking: { fr: 'Enregistrement…', en: 'Registering…', ar: 'جارٍ التسجيل…' },
  deviceMultiTitle: { fr: 'Multi-poste', en: 'Multiple devices', ar: 'عدة أجهزة' },
  deviceMultiStatus: { fr: 'Non activable actuellement', en: 'Not available yet', ar: 'غير متاح حالياً' },
  deviceMultiDescription: { fr: 'Plusieurs postes Windows, Android ou Web pour le même établissement.', en: 'Multiple Windows, Android or Web workstations for the same establishment.', ar: 'عدة محطات Windows أو Android أو الويب لنفس المنشأة.' },
  deviceMultiUnavailableTitle: { fr: 'Le multi-poste n’est pas encore opérationnel', en: 'Multi-device mode is not operational yet', ar: 'وضع الأجهزة المتعددة غير جاهز بعد' },
  deviceMultiUnavailableDescription: { fr: 'La découverte réseau peut détecter des appareils, mais elle ne les authentifie pas et ne les autorise pas à modifier les données métier.', en: 'Network discovery can detect devices, but it does not authenticate them or authorize business-data changes.', ar: 'يمكن لاكتشاف الشبكة العثور على الأجهزة، لكنه لا يصادق عليها ولا يمنحها صلاحية تعديل بيانات العمل.' },
  deviceMultiRequirementPairing: { fr: 'Appairage explicite et authentifié de chaque poste.', en: 'Explicit, authenticated pairing for each workstation.', ar: 'اقتران صريح ومصادق عليه لكل محطة.' },
  deviceMultiRequirementTrust: { fr: 'Registre de confiance partagé, révocation et rotation des clés.', en: 'Shared trust registry, revocation and key rotation.', ar: 'سجل ثقة مشترك وإلغاء الصلاحيات وتدوير المفاتيح.' },
  deviceMultiRequirementTransport: { fr: 'Transport chiffré avec accusés de réception après persistance.', en: 'Encrypted transport with acknowledgements after durable persistence.', ar: 'نقل مشفر مع تأكيد الاستلام بعد الحفظ الدائم.' },
  deviceMultiReadOnlyNotice: { fr: 'Aucune mutation métier ne sera autorisée tant que ces garanties ne sont pas implémentées et vérifiées.', en: 'Business mutations remain blocked until these guarantees are implemented and verified.', ar: 'ستظل تعديلات بيانات العمل محظورة حتى تنفيذ هذه الضمانات والتحقق منها.' },
  deviceRegistryTransitionRequired: { fr: 'Un registre existe déjà. Le changement de mode doit passer par une transition administrateur authentifiée.', en: 'A registry already exists. Changing modes requires an authenticated administrator transition.', ar: 'يوجد سجل بالفعل. يتطلب تغيير الوضع انتقالاً موثقاً من المسؤول.' },

};

export function getTranslation(key: keyof typeof translations, lang: Language): string {
  const item = translations[key];
  if (!item) return key;
  return item[lang] || item['en'] || key;
}
