(() => {
  "use strict";

  const THEME_KEY = "vellum-theme";
  const PREFS_KEY = "vellum-reader-prefs";
  const PREFS_UPDATED_AT_KEY = "vellum-prefs-updated-at";
  const LAYOUT_KEY = "vellum-library-layout";
  const PROGRESS_CACHE_PREFIX = "vellum-progress:";
  const OPDS_FEEDS_KEY = "vellum-opds-feeds";

  const DEFAULT_OPDS_FEEDS = [
    {
      name: "Project Gutenberg OPDS",
      url: "https://www.gutenberg.org/ebooks/search.opds/",
    },
  ];

  const GROUP_COLORS = [
    "#e55a2b",
    "#3d8b6f",
    "#5571c4",
    "#d4922a",
    "#9d5ca3",
    "#2e94a3",
    "#c2445d",
    "#6d7e91",
  ];

  const DEFAULT_PREFS = {
    fontFamily: "serif",
    fontSize: 18,
    lineHeight: 1.72,
    pageWidth: "medium",
    pageTint: "default",
    flowMode: "paginated",
    textAlign: "left",
    keepAwake: true,
    volumePaging: false,
    pdfTone: "day", // "day" | "sepia" | "night"
    pdfLayout: "scroll", // "scroll" | "paged"
    pdfCrop: false,
    audioSpeed: 1.0,
    ttsSpeed: 1.0,
    brightness: 100,
  };

  const state = {
    books: [],
    groups: [],
    tab: "library", // "library" | "reading" | "collections" | "profile"
    drillShelf: null, // null | "all" | "reading" | "favorites" | "finished" | "ungrouped" | "group:<name>"
    filter: "all", // "all" | "epub" | "pdf" | "docx"
    colFilter: "all", // "all" | "groups" | "smart"
    sortBy: "recent", // "recent" | "added" | "title" | "author" | "progress"
    layout: loadLayout(), // "list" | "grid"
    searchOpen: false,
    searchQuery: "",

    currentBook: null, // { summary, content }
    currentChapterIndex: 0,
    pdfViewMode: "reflow", // "reflow" | "original"
    pdfZoom: 100,
    pdfInvert: false,
    pdfLoadedBookId: null,
    pdfPageCount: 0,
    pdfFrames: [],
    pdfRatios: [],
    pdfPageMeta: [],
    pdfRenderGen: 0,
    pdfInFlight: 0,
    pdfScrollRaf: 0,
    pdfZoomRefineTimer: null,
    pdfFloatingPillTimer: null,
    pdfLastScrollTime: 0,
    pdfLastUiKey: "",
    pdfBaseRenderWidth: 1080,
    pdfObserver: null,
    lastLocalProgressWrite: 0,
    isRestoringPosition: false,
    pendingRestoreScrollFrac: 0,
    immersiveReader: false,
    scrubberDragging: false,
    drawerOpen: false,
    drawerTab: "toc",
    prefs: loadPrefs(),

    activeBookForSheet: null,
    editBookId: null,
    pendingConfirm: null, // { type: "book" | "group", idOrName }
    groupModalMode: null, // { mode: "create" } | { mode: "rename", oldName }
    assignBookId: null,
    assignSelectedGroups: new Set(),

    progressTimer: null,
    dragDepth: 0,
    activeSearchQuery: "",

    audioBook: null, // { summary, content } active audiobook (persists in mini-player)
    audioTrackIndex: 0,
    audioPlaying: false,
    audioScrubbing: false,
    audioPendingSeekSecs: null,
    audioAutoPlayOnLoad: false,
    audioSleepEndTime: 0, // 0 = off, -1 = end of chapter, >0 = epoch ms
    audioSleepTimer: null,
    audioLastSaveTime: 0,
    audiobookPendingFiles: [],
    audioAppendBookId: null,
    lastAudioRenderedSec: -1,

    reflowScrollRaf: 0,
    reflowChapterSections: [],
    lastFooterUiKey: "",
    searchRunId: 0,
    libSearchTimer: null,
    bookSearchTimer: null,

    ttsActive: false,
    ttsPaused: false,
    ttsBlockIndex: 0,
    ttsUtteranceSeq: 0,
    ttsCurrentUtteranceId: "",
    ttsBlocks: [],

    editingBookmarkId: null,

    driveStatus: null,
    driveAutoSyncTimer: null,
    driveDownloadingKeys: new Set(),

    updateStatus: null,
    updateDownloadPct: -1,

    discoverSource: "gutenberg", // "gutenberg" | "standard-ebooks" | "openlibrary" | "opds"
    discoverQuery: "",
    discoverTopic: "",
    discoverPage: 1,
    discoverHasNext: false,
    discoverItems: [],
    discoverLoading: false,
    discoverLoadedKey: "",
    discoverImportedMap: {}, // remoteBookId -> localBookId
    opdsFeeds: loadOpdsFeeds(),
    opdsStack: [], // [{ title, url }]
    opdsSubsections: [],
  };

  // DOM References
  const el = {
    fileInput: document.getElementById("file-input"),
    audioFileInput: document.getElementById("audio-file-input"),
    audioEl: document.getElementById("vellum-audio-el"),
    dropOverlay: document.getElementById("drop-overlay"),
    libraryView: document.getElementById("library-view"),
    readerView: document.getElementById("reader-view"),

    appHeader: document.getElementById("app-header"),
    drilldownBackBtn: document.getElementById("drilldown-back-btn"),
    headerTitle: document.getElementById("header-title"),
    headerThemeBtn: document.getElementById("header-theme-btn"),
    headerSearchBtn: document.getElementById("header-search-btn"),
    headerUploadBtn: document.getElementById("header-upload-btn"),
    headerMoreBtn: document.getElementById("header-more-btn"),
    headerSearchWrap: document.getElementById("header-search-wrap"),
    librarySearch: document.getElementById("library-search"),
    clearSearchBtn: document.getElementById("clear-search-btn"),
    filterPillBar: document.getElementById("filter-pill-bar"),
    collectionsPillBar: document.getElementById("collections-pill-bar"),
    collectionsNewPill: document.getElementById("collections-new-pill"),
    discoverPillBar: document.getElementById("discover-pill-bar"),

    uploadStatus: document.getElementById("upload-status"),
    uploadStatusText: document.getElementById("upload-status-text"),
    emptyState: document.getElementById("empty-state"),
    welcomeUploadBtn: document.getElementById("welcome-upload-btn"),
    welcomeGdocsBtn: document.getElementById("welcome-gdocs-btn"),
    welcomeThemeBtn: document.getElementById("welcome-theme-btn"),

    pocketsSection: document.getElementById("pockets-section"),
    pocketsGrid: document.getElementById("pockets-grid"),
    drilldownHero: document.getElementById("drilldown-hero"),
    continueSpotlight: document.getElementById("continue-spotlight"),
    booksSectionHeader: document.getElementById("books-section-header"),
    booksSectionLabel: document.getElementById("books-section-label"),
    libraryCount: document.getElementById("library-count"),
    layoutToggleBtn: document.getElementById("layout-toggle-btn"),
    noResultsState: document.getElementById("no-results-state"),
    noResultsText: document.getElementById("no-results-text"),
    clearFiltersBtn: document.getElementById("clear-filters-btn"),
    emptyShelfUploadBtn: document.getElementById("empty-shelf-upload-btn"),
    bookGrid: document.getElementById("book-grid"),

    discoverSection: document.getElementById("discover-section"),
    discoverOffline: document.getElementById("discover-offline"),
    discoverRetryBtn: document.getElementById("discover-retry-btn"),
    discoverGoLibraryBtn: document.getElementById("discover-go-library-btn"),
    discoverOnline: document.getElementById("discover-online"),
    discoverSearchForm: document.getElementById("discover-search-form"),
    discoverSearchInput: document.getElementById("discover-search-input"),
    discoverTopicsBar: document.getElementById("discover-topics-bar"),
    discoverOpdsPanel: document.getElementById("discover-opds-panel"),
    opdsBackBtn: document.getElementById("opds-back-btn"),
    opdsCurrentLabel: document.getElementById("opds-current-label"),
    opdsAddBtn: document.getElementById("opds-add-btn"),
    discoverOpdsList: document.getElementById("discover-opds-list"),
    discoverOpdsSubsections: document.getElementById("discover-opds-subsections"),
    discoverSourceNote: document.getElementById("discover-source-note"),
    discoverLoading: document.getElementById("discover-loading"),
    discoverLoadingText: document.getElementById("discover-loading-text"),
    discoverError: document.getElementById("discover-error"),
    discoverErrorText: document.getElementById("discover-error-text"),
    discoverErrorRetry: document.getElementById("discover-error-retry"),
    discoverResults: document.getElementById("discover-results"),
    discoverLoadingMore: document.getElementById("discover-loading-more"),
    discoverSentinel: document.getElementById("discover-sentinel"),
    discoverLoadMoreWrap: document.getElementById("discover-load-more-wrap"),
    discoverLoadMoreBtn: document.getElementById("discover-load-more-btn"),

    opdsModal: document.getElementById("opds-modal"),
    opdsForm: document.getElementById("opds-form"),
    opdsNameInput: document.getElementById("opds-name-input"),
    opdsUrlInput: document.getElementById("opds-url-input"),
    opdsCancel: document.getElementById("opds-cancel"),

    profileSection: document.getElementById("profile-section"),
    statTotal: document.getElementById("stat-total"),
    statReading: document.getElementById("stat-reading"),
    statFinished: document.getElementById("stat-finished"),
    statGroups: document.getElementById("stat-groups"),
    profileUploadBtn: document.getElementById("profile-upload-btn"),
    profileGdocsBtn: document.getElementById("profile-gdocs-btn"),
    profileAudiobookBtn: document.getElementById("profile-audiobook-btn"),
    profileNewGroupBtn: document.getElementById("profile-new-group-btn"),

    driveSyncCard: document.getElementById("drive-sync-card"),
    driveStatusBadge: document.getElementById("drive-status-badge"),
    driveSignedOutPanel: document.getElementById("drive-signed-out-panel"),
    driveSignedInPanel: document.getElementById("drive-signed-in-panel"),
    driveSigninBtn: document.getElementById("drive-signin-btn"),
    driveAccountEmail: document.getElementById("drive-account-email"),
    driveLastSync: document.getElementById("drive-last-sync"),
    driveSyncNowBtn: document.getElementById("drive-sync-now-btn"),
    driveErrorBox: document.getElementById("drive-error-box"),
    driveAutoSeg: document.getElementById("drive-auto-seg"),
    driveFilesSeg: document.getElementById("drive-files-seg"),
    driveAudioFilesSeg: document.getElementById("drive-audio-files-seg"),
    driveRemoteBooksWrap: document.getElementById("drive-remote-books-wrap"),
    driveRemoteBooksList: document.getElementById("drive-remote-books-list"),
    driveSignoutBtn: document.getElementById("drive-signout-btn"),

    updateBanner: document.getElementById("update-banner"),
    updateBannerInfo: document.getElementById("update-banner-info"),
    updateBannerTitle: document.getElementById("update-banner-title"),
    updateBannerSub: document.getElementById("update-banner-sub"),
    updateChangelogBtn: document.getElementById("update-changelog-btn"),
    updateStayBtn: document.getElementById("update-stay-btn"),
    updateNowBtn: document.getElementById("update-now-btn"),
    updateProgressTrack: document.getElementById("update-progress-track"),
    updateProgressFill: document.getElementById("update-progress-fill"),
    appUpdatesCard: document.getElementById("app-updates-card"),
    profileAppVersion: document.getElementById("profile-app-version"),
    profileCheckUpdateBtn: document.getElementById("profile-check-update-btn"),
    profileUpdatePrompt: document.getElementById("profile-update-prompt"),
    profileUpdatePromptTitle: document.getElementById("profile-update-prompt-title"),
    profileUpdatePromptSub: document.getElementById("profile-update-prompt-sub"),
    profileChangelogBtn: document.getElementById("profile-changelog-btn"),
    profileStayBtn: document.getElementById("profile-stay-btn"),
    profileUpdateNowBtn: document.getElementById("profile-update-now-btn"),
    updateNotesModal: document.getElementById("update-notes-modal"),
    updateNotesClose: document.getElementById("update-notes-close"),
    updateNotesTitle: document.getElementById("update-notes-title"),
    updateNotesMeta: document.getElementById("update-notes-meta"),
    updateNotesBody: document.getElementById("update-notes-body"),
    updateNotesStay: document.getElementById("update-notes-stay"),
    updateNotesInstall: document.getElementById("update-notes-install"),

    audioMiniPlayer: document.getElementById("audio-mini-player"),
    miniAudioOpen: document.getElementById("mini-audio-open"),
    miniAudioCover: document.getElementById("mini-audio-cover"),
    miniAudioTitle: document.getElementById("mini-audio-title"),
    miniAudioSub: document.getElementById("mini-audio-sub"),
    miniAudioRew: document.getElementById("mini-audio-rew"),
    miniAudioPlay: document.getElementById("mini-audio-play"),
    miniAudioClose: document.getElementById("mini-audio-close"),
    miniAudioProgressFill: document.getElementById("mini-audio-progress-fill"),

    bottomNav: document.getElementById("bottom-nav"),

    // Reader
    backToLibraryBtn: document.getElementById("back-to-library-btn"),
    toggleDrawerBtn: document.getElementById("toggle-drawer-btn"),
    closeDrawerBtn: document.getElementById("close-drawer-btn"),
    drawerScrim: document.getElementById("drawer-scrim"),
    readerDrawer: document.getElementById("reader-drawer"),
    drawerTocPanel: document.getElementById("drawer-toc-panel"),
    drawerBookmarksPanel: document.getElementById("drawer-bookmarks-panel"),
    readerTopCenter: document.getElementById("reader-top-center"),
    readerBookTitle: document.getElementById("reader-book-title"),
    readerChapterSubtitle: document.getElementById("reader-chapter-subtitle"),
    pdfModeToggle: document.getElementById("pdf-mode-toggle"),
    toggleTtsBtn: document.getElementById("toggle-tts-btn"),
    toggleSearchBtn: document.getElementById("toggle-search-btn"),
    bookSearchBar: document.getElementById("book-search-bar"),
    bookSearchInput: document.getElementById("book-search-input"),
    bookSearchCount: document.getElementById("book-search-count"),
    bookSearchResults: document.getElementById("book-search-results"),
    closeSearchBtn: document.getElementById("close-search-btn"),
    ttsBar: document.getElementById("tts-bar"),
    ttsStatusText: document.getElementById("tts-status-text"),
    ttsPrevBtn: document.getElementById("tts-prev-btn"),
    ttsPlayBtn: document.getElementById("tts-play-btn"),
    ttsNextBtn: document.getElementById("tts-next-btn"),
    ttsSpeedBtn: document.getElementById("tts-speed-btn"),
    ttsStopBtn: document.getElementById("tts-stop-btn"),
    addBookmarkBtn: document.getElementById("add-bookmark-btn"),
    typographyBtn: document.getElementById("typography-btn"),
    typographyPopover: document.getElementById("typography-popover"),
    popoverReflowSettings: document.getElementById("popover-reflow-settings"),
    popoverPdfSettings: document.getElementById("popover-pdf-settings"),
    pdfLayoutSeg: document.getElementById("pdf-layout-seg"),
    pdfTonePopSeg: document.getElementById("pdf-tone-pop-seg"),
    pdfCropSeg: document.getElementById("pdf-crop-seg"),
    pdfPopZoomVal: document.getElementById("pdf-pop-zoom-val"),
    pdfPopZoomOut: document.getElementById("pdf-pop-zoom-out"),
    pdfPopZoomReset: document.getElementById("pdf-pop-zoom-reset"),
    pdfPopZoomIn: document.getElementById("pdf-pop-zoom-in"),
    surfacePresetGrid: document.getElementById("surface-preset-grid"),
    fontSizeRange: document.getElementById("font-size-range"),
    fontSizeVal: document.getElementById("font-size-val"),
    fontDecBtn: document.getElementById("font-dec-btn"),
    fontIncBtn: document.getElementById("font-inc-btn"),
    lineHeightRange: document.getElementById("line-height-range"),
    lineHeightVal: document.getElementById("line-height-val"),
    dimmerRange: document.getElementById("dimmer-range"),
    dimmerVal: document.getElementById("dimmer-val"),
    readerDimmerOverlay: document.getElementById("reader-dimmer-overlay"),
    themeToggleReader: document.getElementById("theme-toggle-reader"),
    readerProgressFill: document.getElementById("reader-progress-fill"),
    readerScrollArea: document.getElementById("reader-scroll-area"),
    readerArticle: document.getElementById("reader-article"),
    readerPager: document.getElementById("reader-pager"),
    prevChapterBtn: document.getElementById("prev-chapter-btn"),
    nextChapterBtn: document.getElementById("next-chapter-btn"),
    pagerIndicator: document.getElementById("pager-indicator"),
    originalPdfContainer: document.getElementById("original-pdf-container"),
    nativePdfBar: document.getElementById("native-pdf-bar"),
    nativePdfScroll: document.getElementById("native-pdf-scroll"),
    nativePdfPages: document.getElementById("native-pdf-pages"),
    pdfZoomOut: document.getElementById("pdf-zoom-out"),
    pdfZoomIn: document.getElementById("pdf-zoom-in"),
    pdfZoomReset: document.getElementById("pdf-zoom-reset"),
    pdfCropBtn: document.getElementById("pdf-crop-btn"),
    pdfLayoutBtn: document.getElementById("pdf-layout-btn"),
    pdfToneSeg: document.getElementById("pdf-tone-seg"),
    pdfFloatingPill: document.getElementById("pdf-floating-pill"),
    originalPdfFrame: document.getElementById("original-pdf-frame"),

    audioPlayerContainer: document.getElementById("audio-player-container"),
    audioCoverArt: document.getElementById("audio-cover-art"),
    audioCoverTitle: document.getElementById("audio-cover-title"),
    audioCoverAuthor: document.getElementById("audio-cover-author"),
    audioPlayerTitle: document.getElementById("audio-player-title"),
    audioPlayerAuthor: document.getElementById("audio-player-author"),
    audioPlayerChapter: document.getElementById("audio-player-chapter"),
    audioScrubber: document.getElementById("audio-scrubber"),
    audioTimeElapsed: document.getElementById("audio-time-elapsed"),
    audioOverallMeta: document.getElementById("audio-overall-meta"),
    audioTimeRemaining: document.getElementById("audio-time-remaining"),
    audioPrevBtn: document.getElementById("audio-prev-btn"),
    audioRewBtn: document.getElementById("audio-rew-btn"),
    audioPlayBtn: document.getElementById("audio-play-btn"),
    audioPlayIcon: document.getElementById("audio-play-icon"),
    audioFwdBtn: document.getElementById("audio-fwd-btn"),
    audioNextBtn: document.getElementById("audio-next-btn"),
    audioSpeedBtn: document.getElementById("audio-speed-btn"),
    audioSleepBtn: document.getElementById("audio-sleep-btn"),
    audioChaptersBtn: document.getElementById("audio-chapters-btn"),
    audioBookmarkBtn: document.getElementById("audio-bookmark-btn"),
    immersiveBadge: document.getElementById("immersive-badge"),
    scrubberTooltip: document.getElementById("scrubber-tooltip"),
    chapterProgressRow: document.getElementById("chapter-progress-row"),
    chapterProgressLabel: document.getElementById("chapter-progress-label"),
    chapterProgressPercent: document.getElementById("chapter-progress-percent"),
    chapterProgressTrack: document.getElementById("chapter-progress-track"),
    chapterProgressFill: document.getElementById("chapter-progress-fill"),
    footerLocation: document.getElementById("footer-location"),
    footerPercent: document.getElementById("footer-percent"),
    readerScrubber: document.getElementById("reader-scrubber"),

    // Sheets & Modals
    optionsSheet: document.getElementById("options-sheet"),
    sortOptionsGrid: document.getElementById("sort-options-grid"),
    sheetLayoutBtn: document.getElementById("sheet-layout-btn"),
    sheetLayoutBadge: document.getElementById("sheet-layout-badge"),
    sheetThemeBtn: document.getElementById("sheet-theme-btn"),
    sheetThemeText: document.getElementById("sheet-theme-text"),
    sheetThemeBadge: document.getElementById("sheet-theme-badge"),
    sheetImportGdocsBtn: document.getElementById("sheet-import-gdocs-btn"),
    sheetUploadAudiobookBtn: document.getElementById("sheet-upload-audiobook-btn"),
    sheetNewGroupBtn: document.getElementById("sheet-new-group-btn"),
    sheetGroupControls: document.getElementById("sheet-group-controls"),
    sheetRenameGroupBtn: document.getElementById("sheet-rename-group-btn"),
    sheetDeleteGroupBtn: document.getElementById("sheet-delete-group-btn"),
    optionsSheetClose: document.getElementById("options-sheet-close"),

    bookSheet: document.getElementById("book-sheet"),
    bookSheetCover: document.getElementById("book-sheet-cover"),
    bookSheetTitle: document.getElementById("book-sheet-title"),
    bookSheetSub: document.getElementById("book-sheet-sub"),
    bookSheetRead: document.getElementById("book-sheet-read"),
    bookSheetReadLabel: document.getElementById("book-sheet-read-label"),
    bookSheetFav: document.getElementById("book-sheet-fav"),
    bookSheetFavLabel: document.getElementById("book-sheet-fav-label"),
    bookSheetGroups: document.getElementById("book-sheet-groups"),
    bookSheetEdit: document.getElementById("book-sheet-edit"),
    bookSheetAddTracks: document.getElementById("book-sheet-add-tracks"),
    bookSheetProgress: document.getElementById("book-sheet-progress"),
    bookSheetProgressLabel: document.getElementById("book-sheet-progress-label"),
    bookSheetDelete: document.getElementById("book-sheet-delete"),
    bookSheetClose: document.getElementById("book-sheet-close"),

    confirmModal: document.getElementById("confirm-modal"),
    confirmTitle: document.getElementById("confirm-title"),
    confirmMessage: document.getElementById("confirm-message"),
    confirmCancelBtn: document.getElementById("confirm-cancel-btn"),
    confirmDeleteBtn: document.getElementById("confirm-delete-btn"),

    groupModal: document.getElementById("group-modal"),
    groupModalTitle: document.getElementById("group-modal-title"),
    groupModalForm: document.getElementById("group-modal-form"),
    groupNameInput: document.getElementById("group-name-input"),
    groupModalCancel: document.getElementById("group-modal-cancel"),

    assignGroupsModal: document.getElementById("assign-groups-modal"),
    assignBookLabel: document.getElementById("assign-book-label"),
    assignGroupsList: document.getElementById("assign-groups-list"),
    quickCreateGroupForm: document.getElementById("quick-create-group-form"),
    quickGroupInput: document.getElementById("quick-group-input"),
    assignModalCancel: document.getElementById("assign-modal-cancel"),
    assignModalSave: document.getElementById("assign-modal-save"),

    editBookModal: document.getElementById("edit-book-modal"),
    editBookForm: document.getElementById("edit-book-form"),
    editBookTitleInput: document.getElementById("edit-book-title-input"),
    editBookAuthorInput: document.getElementById("edit-book-author-input"),
    editBookCancel: document.getElementById("edit-book-cancel"),

    gotoModal: document.getElementById("goto-modal"),
    gotoModalTitle: document.getElementById("goto-modal-title"),
    gotoModalDesc: document.getElementById("goto-modal-desc"),
    gotoForm: document.getElementById("goto-form"),
    gotoInput: document.getElementById("goto-input"),
    gotoCancel: document.getElementById("goto-cancel"),

    bookmarkNoteModal: document.getElementById("bookmark-note-modal"),
    bookmarkNoteSub: document.getElementById("bookmark-note-sub"),
    bookmarkNoteForm: document.getElementById("bookmark-note-form"),
    bookmarkLabelInput: document.getElementById("bookmark-label-input"),
    bookmarkNoteInput: document.getElementById("bookmark-note-input"),
    bookmarkNoteCancel: document.getElementById("bookmark-note-cancel"),

    audiobookModal: document.getElementById("audiobook-modal"),
    audiobookForm: document.getElementById("audiobook-form"),
    audiobookPickBtn: document.getElementById("audiobook-pick-btn"),
    audiobookFileSummary: document.getElementById("audiobook-file-summary"),
    audiobookTitleInput: document.getElementById("audiobook-title-input"),
    audiobookAuthorInput: document.getElementById("audiobook-author-input"),
    audiobookCancel: document.getElementById("audiobook-cancel"),
    audiobookSubmit: document.getElementById("audiobook-submit"),

    addSheet: document.getElementById("add-sheet"),
    addSheetFileBtn: document.getElementById("add-sheet-file-btn"),
    addSheetGdocsBtn: document.getElementById("add-sheet-gdocs-btn"),
    addSheetAudioBtn: document.getElementById("add-sheet-audio-btn"),
    addSheetClose: document.getElementById("add-sheet-close"),

    gdocsModal: document.getElementById("gdocs-modal"),
    gdocsCloseBtn: document.getElementById("gdocs-close-btn"),
    gdocsOfflineNotice: document.getElementById("gdocs-offline-notice"),
    gdocsForm: document.getElementById("gdocs-form"),
    gdocsUrlInput: document.getElementById("gdocs-url-input"),
    gdocsPasteBtn: document.getElementById("gdocs-paste-btn"),
    gdocsTitleInput: document.getElementById("gdocs-title-input"),
    gdocsErrorMsg: document.getElementById("gdocs-error-msg"),
    gdocsCancelBtn: document.getElementById("gdocs-cancel-btn"),
    gdocsSubmitBtn: document.getElementById("gdocs-submit-btn"),

    imageLightbox: document.getElementById("image-lightbox"),
    imageLightboxClose: document.getElementById("image-lightbox-close"),
    imageLightboxImg: document.getElementById("image-lightbox-img"),
    imageLightboxCaption: document.getElementById("image-lightbox-caption"),

    toastContainer: document.getElementById("toast-container"),
  };

  /* ========================================================================
     Theme (Editorial Dark & Gallery Light)
     ======================================================================== */

  function initTheme() {
    let saved = null;
    try {
      saved = localStorage.getItem(THEME_KEY);
    } catch (_) {}

    if (saved === "light" || saved === "dark") {
      applyTheme(saved, false);
    } else {
      // Default to Obsidian Dark to match the editorial aesthetic
      applyTheme("dark", false);
    }
  }

  function applyTheme(theme, persist = true) {
    document.documentElement.setAttribute("data-theme", theme);
    if (persist) {
      try {
        localStorage.setItem(THEME_KEY, theme);
      } catch (_) {}
    }

    const isDark = theme === "dark";
    const sunSvg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>`;
    const moonSvg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>`;

    const readerIcon = el.themeToggleReader.querySelector(".theme-icon-wrap");
    if (readerIcon) readerIcon.innerHTML = isDark ? sunSvg : moonSvg;
    el.themeToggleReader.title = isDark ? "Switch to Light mode" : "Switch to Dark mode";

    if (el.headerThemeBtn) {
      el.headerThemeBtn.innerHTML = isDark ? sunSvg : moonSvg;
      const label = isDark ? "Switch to Light Mode" : "Switch to Dark Mode";
      el.headerThemeBtn.title = label;
      el.headerThemeBtn.setAttribute("aria-label", label);
    }

    if (el.welcomeThemeBtn) {
      el.welcomeThemeBtn.textContent = isDark ? "SWITCH TO LIGHT MODE" : "SWITCH TO DARK MODE";
    }
    if (el.sheetThemeText) {
      el.sheetThemeText.textContent = isDark ? "Switch to Light Mode" : "Switch to Dark Mode";
    }
    if (el.sheetThemeBadge) {
      el.sheetThemeBadge.textContent = isDark ? "DARK" : "LIGHT";
    }

    document.querySelectorAll("#profile-theme-seg [data-theme-choice]").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-theme-choice") === theme);
    });

    syncSurfaceSwatches();

    if (window.VellumAndroid && typeof window.VellumAndroid.onThemeChanged === "function") {
      try {
        window.VellumAndroid.onThemeChanged(isDark);
      } catch (_) {}
    }
  }

  function syncSurfaceSwatches() {
    if (!el.surfacePresetGrid) return;
    const theme = document.documentElement.getAttribute("data-theme") || "dark";
    const tint = state.prefs.pageTint === "sepia" ? "sepia" : "default";
    const key = `${theme}-${tint}`;
    el.surfacePresetGrid.querySelectorAll("[data-surface]").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-surface") === key);
    });
  }

  function triggerHaptic() {
    if (window.VellumAndroid && typeof window.VellumAndroid.hapticTick === "function") {
      try {
        window.VellumAndroid.hapticTick();
      } catch (_) {}
    }
  }

  function yieldToMain() {
    if ("scheduler" in window && typeof window.scheduler.yield === "function") {
      return window.scheduler.yield();
    }
    return new Promise((resolve) => setTimeout(resolve, 0));
  }

  function applyDimmer() {
    const brightness = Math.min(100, Math.max(35, Number(state.prefs.brightness) || 100));
    if (el.dimmerRange) el.dimmerRange.value = String(brightness);
    if (el.dimmerVal) el.dimmerVal.textContent = `${brightness}%`;
    if (el.readerDimmerOverlay) {
      const opacity = brightness >= 100 ? 0 : (((100 - brightness) / 65) * 0.68).toFixed(3);
      el.readerDimmerOverlay.style.opacity = String(opacity);
    }
  }

  function syncAndroidReaderState() {
    if (window.VellumAndroid && typeof window.VellumAndroid.setReaderState === "function") {
      try {
        window.VellumAndroid.setReaderState(
          Boolean(state.currentBook),
          Boolean(state.prefs.keepAwake),
          Boolean(state.prefs.volumePaging)
        );
      } catch (_) {}
    }
  }

  function toggleTheme() {
    const current = document.documentElement.getAttribute("data-theme") || "dark";
    applyTheme(current === "dark" ? "light" : "dark", true);
  }

  /* ========================================================================
     Preferences & Layout
     ======================================================================== */

  function loadPrefs() {
    try {
      const raw = localStorage.getItem(PREFS_KEY);
      if (raw) return { ...DEFAULT_PREFS, ...JSON.parse(raw) };
    } catch (_) {}
    return { ...DEFAULT_PREFS };
  }

  function savePrefs() {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(state.prefs));
      localStorage.setItem(PREFS_UPDATED_AT_KEY, new Date().toISOString());
    } catch (_) {}
  }

  function loadOpdsFeeds() {
    try {
      const raw = localStorage.getItem(OPDS_FEEDS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed;
      }
    } catch (_) {}
    return DEFAULT_OPDS_FEEDS.map((f) => ({ ...f }));
  }

  function saveOpdsFeeds() {
    try {
      localStorage.setItem(OPDS_FEEDS_KEY, JSON.stringify(state.opdsFeeds));
    } catch (_) {}
  }

  function isDeviceOnline() {
    if (window.VellumAndroid && typeof window.VellumAndroid.isOnline === "function") {
      try {
        return Boolean(window.VellumAndroid.isOnline());
      } catch (_) {}
    }
    return navigator.onLine !== false;
  }

  function loadLayout() {
    try {
      const v = localStorage.getItem(LAYOUT_KEY);
      if (v === "grid" || v === "list") return v;
    } catch (_) {}
    return "list";
  }

  function setLayout(nextLayout) {
    state.layout = nextLayout;
    try {
      localStorage.setItem(LAYOUT_KEY, state.layout);
    } catch (_) {}
    applyLayoutUI();
    renderView();
  }

  function applyLayoutUI() {
    const isList = state.layout === "list";
    el.bookGrid.classList.toggle("list-mode", isList);

    const gridIcon = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>`;
    const listIcon = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><circle cx="4" cy="6" r="1"/><circle cx="4" cy="12" r="1"/><circle cx="4" cy="18" r="1"/></svg>`;
    if (el.layoutToggleBtn) {
      el.layoutToggleBtn.innerHTML = isList ? gridIcon : listIcon;
      el.layoutToggleBtn.title = isList ? "Switch to Cover Grid" : "Switch to Editorial List";
    }
    if (el.sheetLayoutBtn) {
      el.sheetLayoutBtn.firstElementChild.textContent = isList
        ? "Switch to Cover Grid"
        : "Switch to Editorial List";
    }
    if (el.sheetLayoutBadge) {
      el.sheetLayoutBadge.textContent = isList ? "LIST" : "GRID";
    }
    document.querySelectorAll("#profile-layout-seg [data-layout]").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-layout") === state.layout);
    });
  }

  function applyPrefs() {
    const root = document.documentElement.style;
    const fontMap = {
      serif: "var(--reader-font-serif)",
      sans: "var(--reader-font-sans)",
      mono: "var(--reader-font-mono)",
    };
    const widthMap = {
      narrow: "580px",
      medium: "720px",
      wide: "920px",
    };

    root.setProperty("--reader-active-font", fontMap[state.prefs.fontFamily] || fontMap.serif);
    root.setProperty("--reader-font-size", `${state.prefs.fontSize}px`);
    root.setProperty("--reader-line-height", String(state.prefs.lineHeight));
    root.setProperty("--reader-max-width", widthMap[state.prefs.pageWidth] || widthMap.medium);
    root.setProperty("--reader-text-align", state.prefs.textAlign === "justify" ? "justify" : "left");

    if (state.prefs.pageTint === "sepia") {
      document.documentElement.setAttribute("data-page-tint", "sepia");
    } else {
      document.documentElement.removeAttribute("data-page-tint");
    }

    el.fontSizeRange.value = String(state.prefs.fontSize);
    el.fontSizeVal.textContent = `${state.prefs.fontSize}px`;
    el.lineHeightRange.value = String(state.prefs.lineHeight);
    el.lineHeightVal.textContent = state.prefs.lineHeight.toFixed(2).replace(/0$/, "");
    applyDimmer();
    syncSurfaceSwatches();

    document.querySelectorAll("#typography-popover [data-setting]").forEach((group) => {
      const setting = group.getAttribute("data-setting");
      group.querySelectorAll(".seg-btn").forEach((btn) => {
        btn.classList.toggle("active", btn.getAttribute("data-val") === state.prefs[setting]);
      });
    });

    document.querySelectorAll("[data-profile-setting]").forEach((group) => {
      const setting = group.getAttribute("data-profile-setting");
      group.querySelectorAll(".seg-pill-btn").forEach((btn) => {
        btn.classList.toggle("active", btn.getAttribute("data-val") === state.prefs[setting]);
      });
    });

    document.querySelectorAll("[data-profile-bool]").forEach((group) => {
      const setting = group.getAttribute("data-profile-bool");
      const valStr = String(Boolean(state.prefs[setting]));
      group.querySelectorAll(".seg-pill-btn").forEach((btn) => {
        btn.classList.toggle("active", btn.getAttribute("data-val") === valStr);
      });
    });

    syncSurfaceSwatches();
    syncAndroidReaderState();
  }

  function colorForGroup(name) {
    let hash = 0;
    for (let i = 0; i < name.length; i++) {
      hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
    }
    return GROUP_COLORS[hash % GROUP_COLORS.length];
  }

  /* ========================================================================
     API Calls: Library, Groups & Metadata
     ======================================================================== */

  async function fetchLibrary() {
    try {
      const [booksRes, groupsRes] = await Promise.all([
        fetch("/api/books"),
        fetch("/api/groups"),
      ]);
      if (!booksRes.ok) throw new Error("Failed to load library");
      state.books = await booksRes.json();
      if (groupsRes.ok) {
        state.groups = await groupsRes.json();
      }
      renderView();
    } catch (err) {
      showToast(err.message || "Could not load library", "error");
    }
  }

  const SUPPORTED_DOC_EXTS = new Set([".pdf", ".docx", ".epub"]);
  const SUPPORTED_AUDIO_EXTS = new Set([
    ".m4b",
    ".m4a",
    ".mp3",
    ".ogg",
    ".opus",
    ".flac",
    ".wav",
    ".aac",
    ".webm",
  ]);

  function getFileExt(name) {
    const lower = (name || "").toLowerCase();
    const dotIdx = lower.lastIndexOf(".");
    return dotIdx >= 0 ? lower.slice(dotIdx) : "";
  }

  function formatDurationClock(totalSecs) {
    const s = Math.max(0, Math.floor(Number(totalSecs) || 0));
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const secs = s % 60;
    const pad = (n) => String(n).padStart(2, "0");
    return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${mins}:${pad(secs)}`;
  }

  function formatDurationHuman(totalSecs) {
    const s = Math.max(0, Math.round(Number(totalSecs) || 0));
    if (s <= 0) return "AUDIOBOOK";
    const hrs = Math.floor(s / 3600);
    const mins = Math.max(1, Math.round((s % 3600) / 60));
    if (hrs > 0) return `${hrs}H ${mins}M AUDIO`;
    return `${mins} MIN AUDIO`;
  }

  function xhrUploadFormData(url, formData, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", url);
      xhr.upload.addEventListener("progress", (e) => {
        if (e.lengthComputable && e.total > 0 && typeof onProgress === "function") {
          onProgress(Math.min(100, Math.round((e.loaded / e.total) * 100)));
        }
      });
      xhr.addEventListener("load", () => {
        let payload = {};
        try {
          payload = JSON.parse(xhr.responseText || "{}");
        } catch (_) {}
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(payload);
        } else {
          reject(new Error(payload.error || `Upload failed (HTTP ${xhr.status})`));
        }
      });
      xhr.addEventListener("error", () => reject(new Error("Upload network error")));
      xhr.addEventListener("abort", () => reject(new Error("Upload cancelled")));
      xhr.send(formData);
    });
  }

  async function uploadFiles(fileList) {
    const files = Array.from(fileList || []);
    if (files.length === 0) return;

    const valid = [];
    for (const file of files) {
      const ext = getFileExt(file.name);
      if (ext && !SUPPORTED_DOC_EXTS.has(ext) && !SUPPORTED_AUDIO_EXTS.has(ext)) {
        showToast(
          `Unsupported file "${file.name}". Upload EPUB, PDF, DOCX, or audio (.m4b, .mp3, .m4a, .flac, .ogg, .wav).`,
          "error"
        );
        continue;
      }
      valid.push(file);
    }
    if (valid.length === 0) return;

    const formData = new FormData();
    valid.forEach((f) => formData.append("file", f));

    el.uploadStatus.classList.remove("hidden");
    const baseLabel =
      valid.length === 1
        ? `IMPORTING "${valid[0].name.toUpperCase()}"`
        : `IMPORTING ${valid.length} FILES`;
    el.uploadStatusText.textContent = `${baseLabel}...`;

    try {
      const payload = await xhrUploadFormData("/api/books/upload", formData, (pct) => {
        el.uploadStatusText.textContent =
          pct < 100 ? `${baseLabel} · ${pct}%` : `${baseLabel} · PROCESSING...`;
      });

      const added = payload.books || [];

      if (state.drillShelf && state.drillShelf.startsWith("group:") && added.length > 0) {
        const activeGroup = state.drillShelf.slice(6);
        await Promise.all(
          added.map((b) =>
            fetch(`/api/books/${encodeURIComponent(b.id)}/meta`, {
              method: "PATCH",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ groups: [activeGroup] }),
            })
          )
        );
      }

      await fetchLibrary();

      if (added.length === 1) {
        const b = added[0];
        const trackSuffix =
          b.format === "audio" && (b.chapter_count || 1) > 1
            ? ` (${b.chapter_count} tracks)`
            : "";
        showToast(`Added "${b.title}"${trackSuffix}`, "success");
        await openBook(b.id);
      } else if (added.length > 1) {
        showToast(`Added ${added.length} items`, "success");
      }
    } catch (err) {
      showToast(err.message || "Failed to upload file", "error");
    } finally {
      el.uploadStatus.classList.add("hidden");
      el.fileInput.value = "";
    }
  }

  function openAudiobookModal() {
    state.audiobookPendingFiles = [];
    state.audioAppendBookId = null;
    el.audiobookTitleInput.value = "";
    el.audiobookAuthorInput.value = "";
    el.audiobookFileSummary.classList.add("hidden");
    el.audiobookFileSummary.innerHTML = "";
    el.audiobookSubmit.disabled = true;
    el.audiobookModal.classList.remove("hidden");
  }

  function renderAudiobookPendingFiles() {
    const files = state.audiobookPendingFiles;
    if (!files || files.length === 0) {
      el.audiobookFileSummary.classList.add("hidden");
      el.audiobookFileSummary.innerHTML = "";
      el.audiobookSubmit.disabled = true;
      return;
    }
    const totalBytes = files.reduce((sum, f) => sum + (f.size || 0), 0);
    const preview = files
      .slice(0, 8)
      .map((f) => escapeHtml(f.name))
      .join("<br />");
    const extra = files.length > 8 ? `<br />+${files.length - 8} more files` : "";
    el.audiobookFileSummary.innerHTML = `
      <strong>${files.length} ${files.length === 1 ? "AUDIO FILE" : "AUDIO FILES"} · ${formatBytes(totalBytes)}</strong>
      ${preview}${extra}
    `;
    el.audiobookFileSummary.classList.remove("hidden");
    el.audiobookSubmit.disabled = false;
  }

  async function submitAudiobookModalUpload() {
    const files = state.audiobookPendingFiles;
    if (!files || files.length === 0) return;

    const formData = new FormData();
    const title = el.audiobookTitleInput.value.trim();
    const author = el.audiobookAuthorInput.value.trim();
    if (title) formData.append("title", title);
    if (author) formData.append("author", author);
    files.forEach((f) => formData.append("file", f));

    el.audiobookModal.classList.add("hidden");
    el.uploadStatus.classList.remove("hidden");
    const label =
      files.length === 1
        ? `IMPORTING AUDIOBOOK "${files[0].name.toUpperCase()}"`
        : `IMPORTING AUDIOBOOK (${files.length} TRACKS)`;
    el.uploadStatusText.textContent = `${label}...`;

    try {
      const payload = await xhrUploadFormData("/api/books/upload-audiobook", formData, (pct) => {
        el.uploadStatusText.textContent =
          pct < 100 ? `${label} · ${pct}%` : `${label} · PROCESSING...`;
      });
      const added = (payload.books || [])[0];
      if (added && state.drillShelf && state.drillShelf.startsWith("group:")) {
        await fetch(`/api/books/${encodeURIComponent(added.id)}/meta`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ groups: [state.drillShelf.slice(6)] }),
        });
      }
      await fetchLibrary();
      if (added) {
        showToast(`Imported audiobook "${added.title}"`, "success");
        await openBook(added.id);
      }
    } catch (err) {
      showToast(err.message || "Failed to import audiobook", "error");
    } finally {
      state.audiobookPendingFiles = [];
      el.audioFileInput.value = "";
      el.uploadStatus.classList.add("hidden");
    }
  }

  async function appendTracksToAudiobook(bookId, fileList) {
    const files = Array.from(fileList || []).filter((f) => {
      const ext = getFileExt(f.name);
      return !ext || SUPPORTED_AUDIO_EXTS.has(ext);
    });
    if (files.length === 0) {
      showToast("Please choose valid audio files (.mp3, .m4a, .m4b, .ogg, .flac, .wav)", "error");
      return;
    }

    const formData = new FormData();
    files.forEach((f) => formData.append("file", f));

    el.uploadStatus.classList.remove("hidden");
    el.uploadStatusText.textContent = `ADDING ${files.length} AUDIO TRACKS...`;

    try {
      const updated = await xhrUploadFormData(
        `/api/books/${encodeURIComponent(bookId)}/tracks`,
        formData,
        (pct) => {
          el.uploadStatusText.textContent =
            pct < 100 ? `ADDING TRACKS · ${pct}%` : `PROCESSING TRACKS...`;
        }
      );
      await fetchLibrary();
      if (state.audioBook && state.audioBook.summary.id === bookId) {
        const res = await fetch(`/api/books/${encodeURIComponent(bookId)}`);
        if (res.ok) {
          const fresh = await res.json();
          state.audioBook = fresh;
          if (state.currentBook && state.currentBook.summary.id === bookId) {
            state.currentBook = fresh;
            renderTocPanel();
            updateAudioPlayerUI();
          }
        }
      }
      showToast(`Added ${files.length} track(s) to "${updated.title}"`, "success");
    } catch (err) {
      showToast(err.message || "Could not add audio tracks", "error");
    } finally {
      state.audioAppendBookId = null;
      el.audioFileInput.value = "";
      el.uploadStatus.classList.add("hidden");
    }
  }

  async function toggleFavorite(book) {
    const nextFav = !book.favorite;
    try {
      const res = await fetch(`/api/books/${encodeURIComponent(book.id)}/meta`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ favorite: nextFav }),
      });
      if (!res.ok) throw new Error("Could not update favorite");
      const updated = await res.json();
      const idx = state.books.findIndex((b) => b.id === book.id);
      if (idx !== -1) state.books[idx] = updated;
      renderView();
      showToast(nextFav ? "Added to Favorites" : "Removed from Favorites");
    } catch (err) {
      showToast(err.message || "Failed to update favorite", "error");
    }
  }

  async function saveBookGroups(bookId, groupsArray) {
    try {
      const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/meta`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ groups: groupsArray }),
      });
      if (!res.ok) throw new Error("Failed to update groups");
      await fetchLibrary();
      showToast("Updated groups");
    } catch (err) {
      showToast(err.message || "Could not update groups", "error");
    }
  }

  async function addBookToGroup(bookId, groupName) {
    const book = state.books.find((b) => b.id === bookId);
    if (!book) return;
    const current = book.groups || [];
    if (current.some((g) => g.toLowerCase() === groupName.toLowerCase())) {
      showToast(`Already in ${groupName}`);
      return;
    }
    await saveBookGroups(bookId, [...current, groupName]);
  }

  async function createGroupApi(name) {
    const res = await fetch("/api/groups", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    const payload = await res.json();
    if (!res.ok) throw new Error(payload.error || "Could not create group");
    state.groups = payload;
    renderView();
    return payload;
  }

  async function renameGroupApi(oldName, newName) {
    const res = await fetch(`/api/groups/${encodeURIComponent(oldName)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ new_name: newName }),
    });
    const payload = await res.json();
    if (!res.ok) throw new Error(payload.error || "Could not rename group");
    if (state.drillShelf === `group:${oldName}`) {
      state.drillShelf = `group:${newName}`;
    }
    await fetchLibrary();
  }

  async function deleteGroupApi(name) {
    try {
      const res = await fetch(`/api/groups/${encodeURIComponent(name)}`, {
        method: "DELETE",
      });
      if (!res.ok) throw new Error("Could not delete group");
      if (state.drillShelf === `group:${name}`) {
        state.drillShelf = null;
      }
      await fetchLibrary();
      showToast(`Deleted "${name}"`);
    } catch (err) {
      showToast(err.message || "Failed to delete group", "error");
    }
  }

  function saveLocalProgressCache(bookId, prog) {
    try {
      localStorage.setItem(
        `${PROGRESS_CACHE_PREFIX}${bookId}`,
        JSON.stringify({
          chapter_index: prog.chapter_index,
          scroll_fraction: prog.scroll_fraction,
          percent: prog.percent,
          view_mode: prog.view_mode || null,
          updated_at: Date.now(),
        })
      );
    } catch (_) {}
  }

  function loadBestProgress(summary) {
    const serverProg = summary.progress || {
      chapter_index: 0,
      scroll_fraction: 0,
      percent: 0,
      view_mode: null,
      updated_at: null,
    };
    let cached = null;
    try {
      const raw = localStorage.getItem(`${PROGRESS_CACHE_PREFIX}${summary.id}`);
      if (raw) cached = JSON.parse(raw);
    } catch (_) {}

    if (!cached) return serverProg;
    const serverMs = serverProg.updated_at ? Date.parse(serverProg.updated_at) || 0 : 0;
    const cachedMs = Number(cached.updated_at) || 0;
    if (cachedMs > serverMs) {
      return {
        chapter_index: Number(cached.chapter_index) || 0,
        scroll_fraction: Number(cached.scroll_fraction) || 0,
        percent: Number(cached.percent) || 0,
        view_mode: cached.view_mode || serverProg.view_mode || null,
        updated_at: new Date(cachedMs).toISOString(),
      };
    }
    return serverProg;
  }

  async function openBook(bookId) {
    try {
      const res = await fetch(`/api/books/${encodeURIComponent(bookId)}`);
      const payload = await res.json();
      if (!res.ok) throw new Error(payload.error || "Could not open book");

      resetNativePdfViewer();
      stopTts();
      state.lastFooterUiKey = "";
      state.currentBook = payload;
      const savedProg = loadBestProgress(payload.summary);

      const maxSections = Math.max(
        payload.content.page_count || 0,
        (payload.content.chapters || []).length,
        1
      );
      state.currentChapterIndex = Math.max(
        0,
        Math.min(savedProg.chapter_index || 0, maxSections - 1)
      );
      state.pendingRestoreScrollFrac = Math.min(1, Math.max(0, savedProg.scroll_fraction || 0));
      state.isRestoringPosition = true;
      state.immersiveReader = false;
      el.readerView.classList.remove("immersive");

      state.activeSearchQuery = "";
      el.bookSearchInput.value = "";
      el.bookSearchBar.classList.add("hidden");
      el.bookSearchResults.classList.add("hidden");

      const isPdf = payload.content.format === "pdf";
      const isAudio = payload.content.format === "audio";
      el.pdfModeToggle.classList.toggle("hidden", !isPdf);

      if (isAudio) {
        state.pdfViewMode = "reflow";
        const trackCount = Math.max(1, (payload.content.audio_tracks || []).length);
        const savedTrack = Math.max(0, Math.min(savedProg.chapter_index || 0, trackCount - 1));
        state.currentChapterIndex = savedTrack;
        state.isRestoringPosition = false;
        switchToReaderView();
        await openAudioBookSession(payload, savedTrack, state.pendingRestoreScrollFrac);
        renderReader();
        fetchLibrary();
        return;
      }

      if (isPdf) {
        if (!payload.content.has_extracted_text) {
          state.pdfViewMode = "original";
        } else if (savedProg.view_mode === "original" || savedProg.view_mode === "reflow") {
          state.pdfViewMode = savedProg.view_mode;
        } else {
          // Like ReadEra: open PDFs in Original layout by default on Android
          state.pdfViewMode = hasNativeAndroidPdf() ? "original" : "reflow";
        }
      } else {
        state.pdfViewMode = "reflow";
      }

      switchToReaderView();
      renderReader();
      if (!(isPdf && state.pdfViewMode === "original")) {
        restoreScrollPosition(state.pendingRestoreScrollFrac);
      }
      fetchLibrary();
    } catch (err) {
      state.isRestoringPosition = false;
      showToast(err.message || "Failed to open book", "error");
    }
  }

  async function deleteBook(bookId) {
    try {
      const res = await fetch(`/api/books/${encodeURIComponent(bookId)}`, {
        method: "DELETE",
      });
      if (!res.ok) throw new Error("Failed to delete book");
      try {
        localStorage.removeItem(`${PROGRESS_CACHE_PREFIX}${bookId}`);
      } catch (_) {}
      if (state.audioBook && state.audioBook.summary.id === bookId) {
        stopAndCloseAudioSession(false);
      }
      showToast("Book removed");
      await fetchLibrary();
    } catch (err) {
      showToast(err.message || "Could not delete book", "error");
    }
  }

  function scheduleProgressSave() {
    if (!state.currentBook || state.isRestoringPosition) return;
    if (state.progressTimer) clearTimeout(state.progressTimer);
    // Throttle synchronous localStorage backup during rapid scrolling to prevent frame drops;
    // lifecycle hooks (onPause / visibilitychange / pagehide) always flush immediately.
    const now = Date.now();
    if (now - state.lastLocalProgressWrite >= 200) {
      state.lastLocalProgressWrite = now;
      const scrollFrac = computeCurrentScrollFraction();
      const percent = computeOverallPercent(scrollFrac);
      const viewMode = state.currentBook.content.format === "pdf" ? state.pdfViewMode : "reflow";
      saveLocalProgressCache(state.currentBook.summary.id, {
        chapter_index: state.currentChapterIndex,
        scroll_fraction: scrollFrac,
        percent,
        view_mode: viewMode,
      });
    }
    state.progressTimer = setTimeout(() => saveProgressNow(false), 360);
  }

  async function saveProgressNow(keepalive = false) {
    if (!state.currentBook || state.isRestoringPosition) return;
    if (state.currentBook.content.format === "audio") {
      await saveAudioProgressNow(keepalive);
      return;
    }
    if (state.progressTimer) {
      clearTimeout(state.progressTimer);
      state.progressTimer = null;
    }

    const bookId = state.currentBook.summary.id;
    const scrollFrac = computeCurrentScrollFraction();
    const percent = computeOverallPercent(scrollFrac);
    const viewMode = state.currentBook.content.format === "pdf" ? state.pdfViewMode : "reflow";

    saveLocalProgressCache(bookId, {
      chapter_index: state.currentChapterIndex,
      scroll_fraction: scrollFrac,
      percent,
      view_mode: viewMode,
    });
    updateFooterAndBar(percent);

    try {
      const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/progress`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        keepalive: Boolean(keepalive),
        body: JSON.stringify({
          chapter_index: state.currentChapterIndex,
          scroll_fraction: scrollFrac,
          percent,
          view_mode: viewMode,
        }),
      });
      if (res.ok) {
        const updatedSummary = await res.json();
        if (state.currentBook && state.currentBook.summary.id === bookId) {
          state.currentBook.summary = updatedSummary;
        }
      }
    } catch (_) {}
  }

  async function updateBookInfoApi(bookId, title, author) {
    const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/meta`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, author }),
    });
    const payload = await res.json();
    if (!res.ok) throw new Error(payload.error || "Could not update book details");
    if (state.currentBook && state.currentBook.summary.id === bookId) {
      state.currentBook.summary = payload;
      el.readerBookTitle.textContent = payload.title;
    }
    await fetchLibrary();
    showToast("Saved book details");
  }

  async function toggleBookFinishedOrReset(book) {
    const finished = isBookFinished(book);
    const maxSec = Math.max(book.page_count || 0, book.chapter_count || 1, 1);
    const nextChapter = finished ? 0 : maxSec - 1;
    const nextScroll = finished ? 0 : 1;
    const nextPct = finished ? 0 : 100;

    try {
      const res = await fetch(`/api/books/${encodeURIComponent(book.id)}/progress`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chapter_index: nextChapter,
          scroll_fraction: nextScroll,
          percent: nextPct,
          view_mode: book.progress?.view_mode || null,
        }),
      });
      if (!res.ok) throw new Error("Could not update progress");
      saveLocalProgressCache(book.id, {
        chapter_index: nextChapter,
        scroll_fraction: nextScroll,
        percent: nextPct,
        view_mode: book.progress?.view_mode || null,
      });
      await fetchLibrary();
      showToast(finished ? "Progress reset to start" : "Marked as finished");
    } catch (err) {
      showToast(err.message || "Failed to update progress", "error");
    }
  }

  function updateBookmarkButtonState() {
    if (!el.addBookmarkBtn || !state.currentBook) return;
    const bms = state.currentBook.summary.bookmarks || [];
    const hasHere = bms.some((b) => b.chapter_index === state.currentChapterIndex);
    el.addBookmarkBtn.classList.toggle("bookmarked", hasHere);
    el.addBookmarkBtn.title = hasHere
      ? "Remove bookmark on this page/section"
      : "Bookmark this position";
  }

  async function addBookmarkAtCurrentPosition() {
    if (!state.currentBook) return;
    const { summary, content } = state.currentBook;

    if (content.format === "audio") {
      await addAudioBookmark();
      return;
    }

    const existing = (summary.bookmarks || []).find(
      (b) => b.chapter_index === state.currentChapterIndex
    );
    if (existing) {
      await removeBookmark(existing.id);
      showToast("Removed bookmark");
      return;
    }

    const isOrigPdf = content.format === "pdf" && state.pdfViewMode === "original";
    const ch = content.chapters[state.currentChapterIndex];
    const scrollFrac = computeCurrentScrollFraction();
    const label = isOrigPdf
      ? `Page ${state.currentChapterIndex + 1}`
      : ch
      ? ch.title
      : `Section ${state.currentChapterIndex + 1}`;

    try {
      const res = await fetch(`/api/books/${encodeURIComponent(summary.id)}/bookmarks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chapter_index: state.currentChapterIndex,
          scroll_fraction: scrollFrac,
          label,
          note: null,
        }),
      });
      if (!res.ok) throw new Error("Could not save bookmark");
      const bm = await res.json();
      state.currentBook.summary.bookmarks.push(bm);
      renderBookmarksPanel();
      updateBookmarkButtonState();
      showToast(`Bookmarked "${label}"`);
    } catch (err) {
      showToast(err.message || "Failed to bookmark", "error");
    }
  }

  async function removeBookmark(bookmarkId) {
    if (!state.currentBook) return;
    const bookId = state.currentBook.summary.id;
    try {
      const res = await fetch(
        `/api/books/${encodeURIComponent(bookId)}/bookmarks/${encodeURIComponent(bookmarkId)}`,
        { method: "DELETE" }
      );
      if (!res.ok) throw new Error("Failed to remove bookmark");
      state.currentBook.summary.bookmarks = state.currentBook.summary.bookmarks.filter(
        (b) => b.id !== bookmarkId
      );
      renderBookmarksPanel();
      updateBookmarkButtonState();
    } catch (err) {
      showToast(err.message || "Could not remove bookmark", "error");
    }
  }

  /* ========================================================================
     Shelf Helpers & Filtering
     ======================================================================== */

  function attachPdfCoverThumb(coverEl, book) {
    if (!coverEl || !book) return;
    let coverUrl = null;
    if (book.format === "pdf" && hasNativeAndroidPdf()) {
      coverUrl = `/android-pdf/${encodeURIComponent(book.id)}/page/0?w=260`;
    } else if ((book.format === "epub" || book.format === "audio") && book.cover_image) {
      coverUrl = `/api/books/${encodeURIComponent(book.id)}/cover`;
    }
    if (!coverUrl) return;

    coverEl.classList.remove("has-cover-img");
    const oldImg = coverEl.querySelector(".cover-thumb-img");
    if (oldImg) oldImg.remove();

    const img = document.createElement("img");
    img.className = "cover-thumb-img";
    img.alt = "";
    img.decoding = "async";
    img.loading = "lazy";
    img.addEventListener(
      "load",
      () => {
        if (img.naturalWidth > 0) coverEl.classList.add("has-cover-img");
      },
      { once: true }
    );
    img.addEventListener(
      "error",
      () => {
        img.remove();
        coverEl.classList.remove("has-cover-img");
      },
      { once: true }
    );
    img.src = coverUrl;
    coverEl.prepend(img);
  }

  function isBookReading(b) {
    const pct = Math.round(b.progress?.percent || 0);
    return (pct > 0 && pct < 98) || (Boolean(b.last_opened_at) && pct < 98);
  }

  function isBookFinished(b) {
    return Math.round(b.progress?.percent || 0) >= 98;
  }

  function booksForShelf(shelfKey) {
    return state.books.filter((b) => {
      if (shelfKey === "all") return true;
      if (shelfKey === "audio") return b.format === "audio";
      if (shelfKey === "reading") return isBookReading(b);
      if (shelfKey === "favorites") return Boolean(b.favorite);
      if (shelfKey === "finished") return isBookFinished(b);
      if (shelfKey === "ungrouped") return !(b.groups && b.groups.length > 0);
      if (shelfKey && shelfKey.startsWith("group:")) {
        const target = shelfKey.slice(6).toLowerCase();
        return (b.groups || []).some((g) => g.toLowerCase() === target);
      }
      return true;
    });
  }

  function getShelfLabel(shelfKey) {
    switch (shelfKey) {
      case "all":
        return "All Books";
      case "audio":
        return "Audiobooks";
      case "reading":
        return "Reading Now";
      case "favorites":
        return "Favorites";
      case "finished":
        return "Finished";
      case "ungrouped":
        return "Ungrouped";
      default:
        return shelfKey && shelfKey.startsWith("group:") ? shelfKey.slice(6) : "My Library";
    }
  }

  function getActiveShelfKey() {
    if (state.drillShelf) return state.drillShelf;
    if (state.tab === "reading") return "reading";
    return "all";
  }

  function getFilteredAndSortedBooks(shelfKey) {
    const query = state.searchQuery.trim().toLowerCase();
    const base = booksForShelf(shelfKey);

    const filtered = base.filter((b) => {
      if (state.filter !== "all" && b.format !== state.filter) return false;
      if (query) {
        const hay = `${b.title} ${b.author} ${b.file_name} ${(b.groups || []).join(" ")}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });

    const sorted = [...filtered];
    sorted.sort((a, b) => {
      switch (state.sortBy) {
        case "title":
          return a.title.localeCompare(b.title, undefined, { sensitivity: "base" });
        case "author":
          return a.author.localeCompare(b.author, undefined, { sensitivity: "base" });
        case "added":
          return new Date(b.added_at).getTime() - new Date(a.added_at).getTime();
        case "progress":
          return (b.progress?.percent || 0) - (a.progress?.percent || 0);
        case "recent":
        default: {
          const at = new Date(a.last_opened_at || a.added_at).getTime();
          const bt = new Date(b.last_opened_at || b.added_at).getTime();
          return bt - at;
        }
      }
    });

    return sorted;
  }

  /* ========================================================================
     Master View Renderer (Library / Reading / Collections / Profile / Drill-Down)
     ======================================================================== */

  function renderView() {
    const isDrill = Boolean(state.drillShelf);
    const totalBooks = state.books.length;

    // Bottom nav highlight
    el.bottomNav.querySelectorAll(".bottom-nav-item").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-tab") === state.tab);
    });

    // Header title & back button
    el.drilldownBackBtn.classList.toggle("hidden", !isDrill);
    if (isDrill) {
      el.headerTitle.textContent = getShelfLabel(state.drillShelf);
    } else if (state.tab === "library") {
      el.headerTitle.textContent = "My Library";
    } else if (state.tab === "reading") {
      el.headerTitle.textContent = "Reading";
    } else if (state.tab === "collections") {
      el.headerTitle.textContent = "Collections";
    } else if (state.tab === "discover") {
      el.headerTitle.textContent = "Discover";
    } else {
      el.headerTitle.textContent = "Profile";
    }

    // Header visibility on Welcome screen vs populated app
    const showWelcome = !isDrill && state.tab === "library" && totalBooks === 0;
    const isProfile = !isDrill && state.tab === "profile";
    const isCollectionsRoot = !isDrill && state.tab === "collections";
    const isDiscover = !isDrill && state.tab === "discover";

    el.headerSearchBtn.classList.toggle("hidden", showWelcome || isProfile || isDiscover);
    el.headerMoreBtn.classList.toggle("hidden", isProfile || isDiscover);
    el.filterPillBar.classList.toggle("hidden", showWelcome || isProfile || isCollectionsRoot || isDiscover);
    el.collectionsPillBar.classList.toggle("hidden", !isCollectionsRoot);
    el.discoverPillBar.classList.toggle("hidden", !isDiscover);

    if (showWelcome || isProfile || isDiscover) {
      el.headerSearchWrap.classList.add("hidden");
    } else {
      el.headerSearchWrap.classList.toggle("hidden", !state.searchOpen);
    }

    // Update pill active states
    el.filterPillBar.querySelectorAll(".mono-pill[data-filter]").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-filter") === state.filter);
    });
    el.collectionsPillBar.querySelectorAll(".mono-pill[data-col-filter]").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-col-filter") === state.colFilter);
    });
    el.discoverPillBar.querySelectorAll(".mono-pill[data-discover-source]").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-discover-source") === state.discoverSource);
    });

    // Reset all main stage sections
    el.emptyState.classList.add("hidden");
    el.pocketsSection.classList.add("hidden");
    el.drilldownHero.classList.add("hidden");
    el.continueSpotlight.classList.add("hidden");
    el.booksSectionHeader.classList.add("hidden");
    el.noResultsState.classList.add("hidden");
    el.bookGrid.classList.add("hidden");
    el.discoverSection.classList.add("hidden");
    el.profileSection.classList.add("hidden");

    applyLayoutUI();

    if (isProfile) {
      renderProfileTab();
      return;
    }

    if (isDiscover) {
      renderDiscoverTab();
      return;
    }

    if (showWelcome) {
      el.emptyState.classList.remove("hidden");
      return;
    }

    if (isCollectionsRoot) {
      renderCollectionsPockets(true);
      return;
    }

    // Either Library root (with books), Reading tab, or Drill-down into a specific shelf/group
    const shelfKey = getActiveShelfKey();
    const visible = getFilteredAndSortedBooks(shelfKey);
    const isFiltering = state.filter !== "all" || Boolean(state.searchQuery.trim());

    if (!isDrill && state.tab === "library" && !isFiltering) {
      renderCollectionsPockets(false);
    }

    if (isDrill) {
      renderDrilldownHero(shelfKey, visible.length);
    }

    if (
      (!isDrill && (state.tab === "library" || state.tab === "reading") && !isFiltering) ||
      (isDrill && state.drillShelf === "reading" && !isFiltering)
    ) {
      renderSpotlight();
    }

    el.booksSectionHeader.classList.remove("hidden");
    el.booksSectionLabel.textContent = isFiltering
      ? "MATCHING BOOKS"
      : isDrill
      ? `${getShelfLabel(shelfKey).toUpperCase()}`
      : state.tab === "reading"
      ? "IN PROGRESS"
      : "ALL BOOKS";
    el.libraryCount.textContent = visible.length === 1 ? "1 ITEM" : `${visible.length} ITEMS`;

    if (visible.length === 0) {
      el.noResultsState.classList.remove("hidden");
      if (isFiltering) {
        el.noResultsText.textContent = "NO BOOKS MATCH YOUR FILTER OR SEARCH.";
        el.clearFiltersBtn.classList.remove("hidden");
      } else if (state.tab === "reading" || shelfKey === "reading") {
        el.noResultsText.textContent = "NO BOOKS IN PROGRESS YET. OPEN ANY BOOK TO START READING.";
        el.clearFiltersBtn.classList.add("hidden");
      } else {
        el.noResultsText.textContent = "THIS COLLECTION IS EMPTY.";
        el.clearFiltersBtn.classList.add("hidden");
      }
      return;
    }

    el.bookGrid.classList.remove("hidden");
    renderBookCards(visible);
  }

  /* ========================================================================
     Glassmorphic Collection Pockets (Reference Screen 2)
     ======================================================================== */

  function renderCollectionsPockets(isCollectionsTab) {
    el.pocketsSection.classList.remove("hidden");
    el.pocketsGrid.innerHTML = "";

    const query = state.searchQuery.trim().toLowerCase();
    const smartPockets = [
      { key: "all", name: "All Books", color: "#e55a2b", kind: "smart" },
      { key: "favorites", name: "Favorites", color: "#f5b942", kind: "smart" },
      { key: "reading", name: "Reading Now", color: "#3d8b6f", kind: "smart" },
      { key: "finished", name: "Finished", color: "#5571c4", kind: "smart" },
    ];
    if (booksForShelf("audio").length > 0) {
      smartPockets.splice(1, 0, { key: "audio", name: "Audiobooks", color: "#9d5ca3", kind: "smart" });
    }

    const ungroupedBooks = booksForShelf("ungrouped");
    if (state.groups.length > 0 && ungroupedBooks.length > 0) {
      smartPockets.push({ key: "ungrouped", name: "Ungrouped", color: "#6d7e91", kind: "smart" });
    }

    const groupPockets = state.groups.map((g) => ({
      key: `group:${g}`,
      name: g,
      color: colorForGroup(g),
      kind: "group",
    }));

    let pockets = [];
    if (isCollectionsTab) {
      if (state.colFilter === "groups") {
        pockets = groupPockets;
      } else if (state.colFilter === "smart") {
        pockets = smartPockets;
      } else {
        pockets = [...groupPockets, ...smartPockets];
      }
    } else {
      // On Library home: show All Books, Favorites, Reading Now + custom groups (compact & inviting like Screen 2!)
      const homeSmart = [
        { key: "all", name: "All Books", color: "#e55a2b", kind: "smart" },
        { key: "favorites", name: "Favorites", color: "#f5b942", kind: "smart" },
      ];
      if (groupPockets.length === 0) {
        homeSmart.push({ key: "reading", name: "Reading", color: "#3d8b6f", kind: "smart" });
      }
      pockets = [...homeSmart, ...groupPockets.slice(0, 6)];
    }

    if (query) {
      pockets = pockets.filter((p) => p.name.toLowerCase().includes(query));
    }

    for (const pocket of pockets) {
      const items = booksForShelf(pocket.key);
      const previewBooks = items.slice(0, 3);

      const card = document.createElement("button");
      card.type = "button";
      card.className = "pocket-card";
      card.setAttribute("aria-label", `${pocket.name}, ${items.length} items`);

      let booksHtml = "";
      if (previewBooks.length === 0) {
        booksHtml = `
          <div class="pocket-empty-placeholder">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
              <path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20" />
            </svg>
          </div>
        `;
      } else {
        booksHtml = previewBooks
          .map((b, idx) => {
            const slotClass = previewBooks.length === 1 ? "single" : `slot-${idx}`;
            return `
              <div class="pocket-mini-book ${slotClass}" data-cover="${escapeAttr(b.cover_theme)}">
                <span class="pocket-mini-fmt">${escapeHtml(b.format.toUpperCase())}</span>
                <span class="pocket-mini-title">${escapeHtml(b.title)}</span>
              </div>
            `;
          })
          .join("");
      }

      card.innerHTML = `
        <div class="pocket-stage">
          <div class="pocket-books">${booksHtml}</div>
          <div class="pocket-glass">
            <span class="pocket-rivet tl"></span>
            <span class="pocket-rivet tr"></span>
            <span class="pocket-rivet bl"></span>
            <span class="pocket-rivet br"></span>
            <span class="pocket-color-bar" style="background:${pocket.color}"></span>
          </div>
        </div>
        <div class="pocket-name">${escapeHtml(pocket.name)}</div>
        <div class="pocket-count">${items.length} ${items.length === 1 ? "ITEM" : "ITEMS"}</div>
      `;

      const miniEls = card.querySelectorAll(".pocket-mini-book");
      previewBooks.forEach((b, idx) => {
        if (miniEls[idx]) attachPdfCoverThumb(miniEls[idx], b);
      });

      card.addEventListener("click", () => {
        state.drillShelf = pocket.key;
        state.filter = "all";
        renderView();
        window.scrollTo({ top: 0, behavior: "instant" });
      });

      // Drag-and-drop book onto custom group pocket
      if (pocket.kind === "group") {
        card.addEventListener("dragover", (e) => {
          if (e.dataTransfer?.types?.includes("text/vellum-book-id")) {
            e.preventDefault();
            card.classList.add("drag-over");
          }
        });
        card.addEventListener("dragleave", () => card.classList.remove("drag-over"));
        card.addEventListener("drop", (e) => {
          e.preventDefault();
          e.stopPropagation();
          card.classList.remove("drag-over");
          const bookId = e.dataTransfer?.getData("text/vellum-book-id");
          if (bookId) addBookToGroup(bookId, pocket.name);
        });
      }

      el.pocketsGrid.appendChild(card);
    }

    // Add "+ New Group" glass pocket card
    if (!query && (!isCollectionsTab || state.colFilter !== "smart")) {
      const addCard = document.createElement("button");
      addCard.type = "button";
      addCard.className = "pocket-card new-group-pocket";
      addCard.innerHTML = `
        <div class="pocket-stage">
          <div class="pocket-glass">
            <span class="pocket-rivet tl"></span>
            <span class="pocket-rivet tr"></span>
            <span class="pocket-rivet bl"></span>
            <span class="pocket-rivet br"></span>
            <svg class="pocket-plus" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <path d="M12 5v14M5 12h14" />
            </svg>
          </div>
        </div>
        <div class="pocket-name">New Group</div>
        <div class="pocket-count">CREATE SHELF</div>
      `;
      addCard.addEventListener("click", () => openGroupModal({ mode: "create" }));
      el.pocketsGrid.appendChild(addCard);
    }
  }

  function renderDrilldownHero(shelfKey, count) {
    const isCustomGroup = shelfKey.startsWith("group:");
    const groupName = isCustomGroup ? shelfKey.slice(6) : null;
    const eyebrow = isCustomGroup ? "CUSTOM GROUP" : "SMART COLLECTION";

    el.drilldownHero.classList.remove("hidden");
    el.drilldownHero.innerHTML = `
      <div class="drilldown-hero-left">
        <div class="drilldown-hero-eyebrow">${eyebrow}</div>
        <div class="drilldown-hero-stat">${count} ${count === 1 ? "book" : "books"} in ${escapeHtml(getShelfLabel(shelfKey))}</div>
      </div>
      <div class="drilldown-hero-actions">
        ${
          isCustomGroup
            ? `<button id="hero-rename-btn" class="secondary-pill-btn" type="button">RENAME</button>`
            : ""
        }
      </div>
    `;

    const renameBtn = el.drilldownHero.querySelector("#hero-rename-btn");
    if (renameBtn && groupName) {
      renameBtn.addEventListener("click", () => openGroupModal({ mode: "rename", oldName: groupName }));
    }
  }

  function renderSpotlight() {
    const candidate = state.books
      .filter((b) => b.last_opened_at && !isBookFinished(b))
      .sort((a, b) => new Date(b.last_opened_at).getTime() - new Date(a.last_opened_at).getTime())[0];

    if (!candidate) return;

    const pct = Math.round(candidate.progress?.percent || 0);
    const isAudio = candidate.format === "audio";
    const remainingText = isAudio && candidate.duration_secs
      ? `${formatDurationClock(candidate.duration_secs * (1 - pct / 100))} LEFT`
      : `${Math.max(1, Math.round((candidate.reading_minutes || 1) * (1 - pct / 100)))} MIN LEFT`;

    el.continueSpotlight.classList.remove("hidden");
    el.continueSpotlight.innerHTML = `
      <div class="spotlight-card" role="button" tabindex="0">
        <div class="spotlight-cover" data-cover="${escapeAttr(candidate.cover_theme)}">
          <span class="format-pill">${escapeHtml(candidate.format.toUpperCase())}</span>
          <div class="spotlight-cover-title">${escapeHtml(candidate.title)}</div>
        </div>
        <div class="spotlight-info">
          <div class="spotlight-eyebrow">${isAudio ? "CONTINUE LISTENING" : "CONTINUE READING"}</div>
          <h3 class="spotlight-title">${escapeHtml(candidate.title)}</h3>
          <div class="spotlight-meta">${escapeHtml(candidate.author)} · ${remainingText}</div>
          <div class="progress-inline">
            <div class="card-progress-bar"><div class="card-progress-fill" style="width:${pct}%"></div></div>
            <span class="spotlight-pct">${pct}%</span>
          </div>
        </div>
      </div>
    `;

    const card = el.continueSpotlight.querySelector(".spotlight-card");
    attachPdfCoverThumb(el.continueSpotlight.querySelector(".spotlight-cover"), candidate);
    card.addEventListener("click", () => openBook(candidate.id));
  }

  /* ========================================================================
     Editorial Book List & Cover Grid (Reference Screen 3)
     ======================================================================== */

  function renderBookCards(books) {
    el.bookGrid.innerHTML = "";
    const starSvg = `<svg viewBox="0 0 24 24" fill="currentColor"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>`;
    const dotsSvg = `<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="19" cy="12" r="1.7"/></svg>`;

    const frag = document.createDocumentFragment();
    books.forEach((book, idx) => {
      const card = document.createElement("article");
      card.className = idx >= 8 ? "book-card cv-deferred" : "book-card";
      card.draggable = true;
      card.addEventListener("dragstart", (e) => {
        e.dataTransfer?.setData("text/vellum-book-id", book.id);
      });

      const pct = Math.round(book.progress?.percent || 0);
      const timeStat =
        book.format === "audio"
          ? formatDurationHuman(book.duration_secs)
          : book.format === "pdf" && book.page_count
          ? `${book.page_count} ${book.page_count === 1 ? "PAGE" : "PAGES"}`
          : `${book.reading_minutes} MIN READ`;
      let progressText = book.format === "audio" ? "AUDIOBOOK" : book.format.toUpperCase();
      if (pct > 0) {
        if (book.format === "audio") {
          if ((book.chapter_count || 0) > 1) {
            const curTr = Math.min(book.chapter_count, (book.progress?.chapter_index || 0) + 1);
            progressText = `TRACK ${curTr}/${book.chapter_count} · ${pct}%`;
          } else {
            progressText = `${pct}% LISTENED`;
          }
        } else if (book.format === "pdf" && book.page_count) {
          const curPage = Math.min(book.page_count, (book.progress?.chapter_index || 0) + 1);
          progressText = `PAGE ${curPage}/${book.page_count} · ${pct}%`;
        } else if ((book.chapter_count || 0) > 1) {
          const curCh = Math.min(book.chapter_count, (book.progress?.chapter_index || 0) + 1);
          progressText = `CH ${curCh}/${book.chapter_count} · ${pct}%`;
        } else {
          progressText = `${pct}% READ`;
        }
      }

      const groupChipsHtml = (book.groups || [])
        .map(
          (g) =>
            `<span class="group-chip"><span class="chip-dot" style="background:${colorForGroup(g)}"></span>${escapeHtml(g)}</span>`
        )
        .join("");

      card.innerHTML = `
        <div class="book-cover" data-cover="${escapeAttr(book.cover_theme)}">
          <span class="format-pill">${escapeHtml(book.format.toUpperCase())}</span>
          <div>
            <div class="cover-title">${escapeHtml(book.title)}</div>
            <div class="cover-author">${escapeHtml(book.author)}</div>
          </div>
        </div>
        <div class="book-meta">
          <div class="book-row-title-line">
            <div class="book-row-title">${escapeHtml(book.title)}</div>
            ${book.favorite ? `<span class="inline-star" aria-label="Favorite">${starSvg}</span>` : ""}
          </div>
          <div class="book-row-author">${escapeHtml(book.author)}</div>
          <div class="book-row-sub">
            <span>${escapeHtml(timeStat)}</span>
            <span>·</span>
            <span>${escapeHtml(progressText)}</span>
          </div>
          ${
            pct > 0
              ? `<div class="card-progress-bar" style="margin-top:4px;max-width:160px"><div class="card-progress-fill" style="width:${pct}%"></div></div>`
              : ""
          }
          ${groupChipsHtml ? `<div class="book-row-groups">${groupChipsHtml}</div>` : ""}
        </div>
        <button class="book-more-btn" type="button" aria-label="Options for ${escapeAttr(book.title)}">
          ${dotsSvg}
        </button>
      `;

      attachPdfCoverThumb(card.querySelector(".book-cover"), book);
      let longPressFired = false;
      let longPressTimer = null;
      let lpStartX = 0;
      let lpStartY = 0;

      card.addEventListener(
        "touchstart",
        (e) => {
          if (e.touches.length !== 1 || e.target.closest(".book-more-btn")) return;
          longPressFired = false;
          lpStartX = e.touches[0].clientX;
          lpStartY = e.touches[0].clientY;
          longPressTimer = setTimeout(() => {
            longPressTimer = null;
            longPressFired = true;
            triggerHaptic();
            openBookSheet(book);
          }, 460);
        },
        { passive: true }
      );
      card.addEventListener(
        "touchmove",
        (e) => {
          if (!longPressTimer || e.touches.length !== 1) return;
          if (
            Math.abs(e.touches[0].clientX - lpStartX) > 10 ||
            Math.abs(e.touches[0].clientY - lpStartY) > 10
          ) {
            clearTimeout(longPressTimer);
            longPressTimer = null;
          }
        },
        { passive: true }
      );
      card.addEventListener(
        "touchend",
        () => {
          if (longPressTimer) {
            clearTimeout(longPressTimer);
            longPressTimer = null;
          }
        },
        { passive: true }
      );

      card.addEventListener("click", (e) => {
        if (longPressFired) {
          e.preventDefault();
          longPressFired = false;
          return;
        }
        openBook(book.id);
      });
      card.querySelector(".book-more-btn").addEventListener("click", (e) => {
        e.stopPropagation();
        triggerHaptic();
        openBookSheet(book);
      });

      frag.appendChild(card);
    });
    el.bookGrid.appendChild(frag);
  }

  function renderProfileTab() {
    el.profileSection.classList.remove("hidden");
    el.statTotal.textContent = String(state.books.length);
    el.statReading.textContent = String(state.books.filter(isBookReading).length);
    el.statFinished.textContent = String(state.books.filter(isBookFinished).length);
    el.statGroups.textContent = String(state.groups.length);
    applyPrefs();
    applyLayoutUI();
    refreshDriveStatus();
    refreshUpdateStatus();
  }

  /* ========================================================================
     GitHub Releases In-App Auto-Updater (Offline-First)
     ======================================================================== */

  function hasNativeUpdater() {
    try {
      return Boolean(
        window.VellumAndroid &&
          typeof window.VellumAndroid.hasAppUpdater === "function" &&
          window.VellumAndroid.hasAppUpdater()
      );
    } catch (_) {
      return false;
    }
  }

  function refreshUpdateStatus() {
    if (!hasNativeUpdater()) {
      if (el.updateBanner) el.updateBanner.classList.add("hidden");
      if (el.appUpdatesCard) el.appUpdatesCard.classList.add("hidden");
      return;
    }
    if (el.appUpdatesCard) el.appUpdatesCard.classList.remove("hidden");
    try {
      const raw = window.VellumAndroid.updateGetStatus();
      if (raw) state.updateStatus = JSON.parse(raw);
    } catch (_) {}
    renderUpdateUI();
  }

  function renderUpdateUI() {
    if (!hasNativeUpdater()) return;
    const st = state.updateStatus || {
      current_version: "1.5.0",
      checking: false,
      downloading: false,
      has_update: false,
      dismissed_tag: "",
      release: null,
    };

    const curVer = st.current_version || "1.7.2";
    const rel = st.release;
    const isDismissed = Boolean(rel && st.dismissed_tag && st.dismissed_tag === rel.tag_name);

    if (el.profileAppVersion) {
      el.profileAppVersion.textContent = st.has_update && rel
        ? `v${curVer} · New version ${rel.tag_name} available`
        : `v${curVer} · GitHub Releases`;
    }
    if (el.profileCheckUpdateBtn) {
      el.profileCheckUpdateBtn.disabled = Boolean(st.checking || st.downloading);
      el.profileCheckUpdateBtn.textContent = st.checking
        ? "CHECKING..."
        : st.downloading
        ? "UPDATING..."
        : "CHECK NOW";
    }

    if (el.profileUpdatePrompt) {
      const showProfilePrompt = Boolean(st.has_update && rel);
      el.profileUpdatePrompt.classList.toggle("hidden", !showProfilePrompt);
      if (showProfilePrompt && rel) {
        const tag = rel.tag_name || "New Version";
        if (el.profileUpdatePromptTitle) {
          el.profileUpdatePromptTitle.textContent = `NEW VERSION · ${tag.toUpperCase()}`;
        }
        if (el.profileUpdatePromptSub) {
          const sizeLabel = rel.apk_size > 0 ? `${formatBytes(rel.apk_size)} · ` : "";
          el.profileUpdatePromptSub.textContent = `${sizeLabel}Installed: v${curVer}`;
        }
        if (el.profileUpdateNowBtn) {
          el.profileUpdateNowBtn.disabled = Boolean(st.downloading);
          el.profileUpdateNowBtn.textContent =
            st.downloading && state.updateDownloadPct >= 0 ? `${state.updateDownloadPct}%` : "UPDATE";
        }
        if (el.profileStayBtn) {
          el.profileStayBtn.disabled = Boolean(st.downloading);
          el.profileStayBtn.classList.toggle("hidden", isDismissed);
        }
      }
    }

    if (!el.updateBanner) return;
    const shouldShow = Boolean(st.has_update && rel && (!isDismissed || st.downloading));
    el.updateBanner.classList.toggle("hidden", !shouldShow);
    if (!shouldShow || !rel) return;

    const tag = rel.tag_name || "New Version";
    if (st.downloading || state.updateDownloadPct >= 0) {
      const pct = Math.max(0, Math.min(100, state.updateDownloadPct));
      if (el.updateBannerTitle) el.updateBannerTitle.textContent = `DOWNLOADING ${tag.toUpperCase()}...`;
      if (el.updateBannerSub) el.updateBannerSub.textContent = pct >= 100 ? "Preparing Android installer..." : `${pct}% complete`;
      if (el.updateNowBtn) {
        el.updateNowBtn.disabled = true;
        el.updateNowBtn.textContent = pct >= 100 ? "INSTALLING" : `${pct}%`;
      }
      if (el.updateStayBtn) el.updateStayBtn.disabled = true;
      if (el.updateChangelogBtn) el.updateChangelogBtn.disabled = true;
      if (el.updateProgressTrack) el.updateProgressTrack.classList.remove("hidden");
      if (el.updateProgressFill) el.updateProgressFill.style.width = `${pct}%`;
    } else {
      if (el.updateBannerTitle) el.updateBannerTitle.textContent = `NEW VERSION · ${tag.toUpperCase()}`;
      if (el.updateBannerSub) {
        const sizeLabel = rel.apk_size > 0 ? `${formatBytes(rel.apk_size)} · ` : "";
        el.updateBannerSub.textContent = `${sizeLabel}Current v${curVer}`;
      }
      if (el.updateNowBtn) {
        el.updateNowBtn.disabled = false;
        el.updateNowBtn.textContent = "UPDATE";
      }
      if (el.updateStayBtn) el.updateStayBtn.disabled = false;
      if (el.updateChangelogBtn) el.updateChangelogBtn.disabled = false;
      if (el.updateProgressTrack) el.updateProgressTrack.classList.add("hidden");
    }
  }

  function checkAppUpdate(force = false) {
    if (!hasNativeUpdater()) return;
    if (!isDeviceOnline()) {
      if (force) showToast("Internet connection required to check for updates", "error");
      return;
    }
    if (force && el.profileCheckUpdateBtn) {
      el.profileCheckUpdateBtn.disabled = true;
      el.profileCheckUpdateBtn.textContent = "CHECKING...";
    }
    try {
      window.VellumAndroid.updateCheck(Boolean(force));
    } catch (_) {}
  }

  function dismissCurrentUpdate() {
    const tag = state.updateStatus?.release?.tag_name;
    if (!tag || !hasNativeUpdater()) return;
    try {
      window.VellumAndroid.updateDismiss(tag);
    } catch (_) {}
    if (el.updateNotesModal) el.updateNotesModal.classList.add("hidden");
    refreshUpdateStatus();
    showToast(`Staying on v${state.updateStatus?.current_version || "1.5.0"}`);
  }

  function triggerUpdateInstall() {
    const rel = state.updateStatus?.release;
    if (!rel || !hasNativeUpdater()) return;
    if (!isDeviceOnline()) {
      showToast("Internet connection required to download update", "error");
      return;
    }
    if (el.updateNotesModal) el.updateNotesModal.classList.add("hidden");
    state.updateDownloadPct = 0;
    renderUpdateUI();
    try {
      window.VellumAndroid.updateInstall(
        rel.apk_url || "",
        rel.html_url || "",
        rel.tag_name || ""
      );
    } catch (_) {
      state.updateDownloadPct = -1;
      renderUpdateUI();
    }
  }

  function formatChangelogMarkdown(rawText) {
    const src = String(rawText || "").replace(/\r\n/g, "\n").trim();
    if (!src) return `<p>A new version of Vellum is available on GitHub.</p>`;
    const formatInline = (line) =>
      escapeHtml(line)
        .replace(/`([^`]+)`/g, "<code>$1</code>")
        .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");

    const lines = src.split("\n");
    const out = [];
    let inList = false;
    const closeList = () => {
      if (inList) {
        out.push("</ul>");
        inList = false;
      }
    };

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || /^-{3,}$/.test(line)) {
        closeList();
        continue;
      }
      const headingMatch = line.match(/^#{1,4}\s+(.+)$/);
      if (headingMatch) {
        closeList();
        out.push(`<h4>${formatInline(headingMatch[1])}</h4>`);
        continue;
      }
      const bulletMatch = line.match(/^[-*•]\s+(.+)$/) || line.match(/^\d+\.\s+(.+)$/);
      if (bulletMatch) {
        if (!inList) {
          out.push("<ul>");
          inList = true;
        }
        out.push(`<li>${formatInline(bulletMatch[1])}</li>`);
        continue;
      }
      closeList();
      out.push(`<p>${formatInline(line)}</p>`);
    }
    closeList();
    return out.join("");
  }

  function openUpdateNotesModal() {
    const rel = state.updateStatus?.release;
    if (!rel || !el.updateNotesModal) return;
    const curVer = state.updateStatus?.current_version || "1.5.3";
    if (el.updateNotesTitle) el.updateNotesTitle.textContent = rel.title || `Vellum ${rel.tag_name}`;
    if (el.updateNotesMeta) {
      const sizeStr = rel.apk_size > 0 ? ` · ${formatBytes(rel.apk_size)}` : "";
      el.updateNotesMeta.textContent = `Changelog for ${rel.tag_name} (installed: v${curVer})${sizeStr}`;
    }
    if (el.updateNotesBody) {
      el.updateNotesBody.innerHTML = formatChangelogMarkdown(rel.notes);
    }
    el.updateNotesModal.classList.remove("hidden");
  }

  window.vellumOnUpdateEvent = (ev) => {
    if (!ev || typeof ev !== "object") return;
    if (ev.status) {
      state.updateStatus = ev.status;
    }
    if (ev.type === "download_progress") {
      state.updateDownloadPct = Number(ev.percent) || 0;
      renderUpdateUI();
      return;
    }
    if (ev.type === "needs_install_permission") {
      state.updateDownloadPct = -1;
      renderUpdateUI();
      showToast("Allow 'Install unknown apps' for Vellum — download will resume automatically", "info");
      return;
    }
    if (ev.type === "install_prompted") {
      state.updateDownloadPct = -1;
      renderUpdateUI();
      return;
    }
    if (ev.type === "install_cancelled") {
      state.updateDownloadPct = -1;
      renderUpdateUI();
      showToast("Update cancelled");
      return;
    }
    if (ev.type === "install_done") {
      state.updateDownloadPct = -1;
      renderUpdateUI();
      showToast("Vellum updated!", "success");
      return;
    }
    if (ev.type === "check_error" || ev.type === "download_error" || ev.type === "install_error") {
      state.updateDownloadPct = -1;
      renderUpdateUI();
      showToast(ev.error || "Update failed", "error");
      return;
    }
    if (ev.type === "up_to_date") {
      renderUpdateUI();
      if (ev.force) {
        showToast(`You're on the latest version (v${state.updateStatus?.current_version || "1.5.0"})`, "success");
      }
      return;
    }
    if (ev.type === "update_available") {
      renderUpdateUI();
      if (ev.force && ev.release?.tag_name) {
        showToast(`Update ${ev.release.tag_name} is available!`, "success");
      }
      return;
    }
    renderUpdateUI();
  };

  /* ========================================================================
     Google Drive Cloud Sync (Offline-First, OAuth 2.0 PKCE)
     ======================================================================== */

  function hasNativeDriveSync() {
    try {
      return Boolean(
        window.VellumAndroid &&
          typeof window.VellumAndroid.hasGoogleDriveSync === "function" &&
          window.VellumAndroid.hasGoogleDriveSync()
      );
    } catch (_) {
      return false;
    }
  }

  function refreshDriveStatus() {
    if (!el.driveSyncCard) return;
    if (!hasNativeDriveSync()) {
      el.driveSyncCard.classList.add("hidden");
      return;
    }
    el.driveSyncCard.classList.remove("hidden");
    try {
      const raw = window.VellumAndroid.driveGetStatus();
      if (raw) {
        state.driveStatus = JSON.parse(raw);
      }
    } catch (_) {}
    renderDriveSyncCard();
  }

  function formatSyncTimestamp(iso) {
    if (!iso) return "Not synced yet";
    const ms = Date.parse(iso);
    if (!ms || Number.isNaN(ms)) return "Not synced yet";
    const diffSec = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (diffSec < 45) return "Synced just now";
    if (diffSec < 3600) return `Synced ${Math.round(diffSec / 60)}m ago`;
    if (diffSec < 86400) return `Synced ${Math.round(diffSec / 3600)}h ago`;
    try {
      return `Synced ${new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" })}`;
    } catch (_) {
      return "Synced";
    }
  }

  function renderDriveSyncCard() {
    if (!el.driveSyncCard) return;
    if (!hasNativeDriveSync()) {
      el.driveSyncCard.classList.add("hidden");
      return;
    }
    el.driveSyncCard.classList.remove("hidden");
    const st = state.driveStatus || {
      signed_in: false,
      email: "",
      syncing: false,
      last_sync_at: "",
      last_error: "",
      auto_sync: true,
      sync_book_files: false,
      sync_audio_files: false,
      remote_books: [],
    };

    const online = isDeviceOnline();
    if (el.driveStatusBadge) {
      el.driveStatusBadge.classList.remove("connected", "syncing");
      if (!st.signed_in) {
        el.driveStatusBadge.textContent = "OFF";
      } else if (st.syncing) {
        el.driveStatusBadge.textContent = "SYNCING...";
        el.driveStatusBadge.classList.add("syncing");
      } else if (!online) {
        el.driveStatusBadge.textContent = "OFFLINE";
      } else {
        el.driveStatusBadge.textContent = "CONNECTED";
        el.driveStatusBadge.classList.add("connected");
      }
    }

    if (el.driveSignedOutPanel) el.driveSignedOutPanel.classList.toggle("hidden", Boolean(st.signed_in));
    if (el.driveSignedInPanel) el.driveSignedInPanel.classList.toggle("hidden", !st.signed_in);
    if (!st.signed_in) return;

    if (el.driveAccountEmail) {
      el.driveAccountEmail.textContent = st.email || st.display_name || "Google Drive Connected";
    }
    if (el.driveLastSync) {
      el.driveLastSync.textContent = st.syncing
        ? "Syncing with Google Drive..."
        : !online
        ? `${formatSyncTimestamp(st.last_sync_at)} · Offline`
        : formatSyncTimestamp(st.last_sync_at);
    }
    if (el.driveSyncNowBtn) {
      el.driveSyncNowBtn.disabled = Boolean(st.syncing);
      el.driveSyncNowBtn.textContent = st.syncing ? "SYNCING..." : "SYNC NOW";
    }
    if (el.driveErrorBox) {
      const hasErr = Boolean(st.last_error);
      el.driveErrorBox.classList.toggle("hidden", !hasErr);
      el.driveErrorBox.textContent = st.last_error || "";
    }

    if (el.driveAutoSeg) {
      const valStr = st.auto_sync !== false ? "true" : "false";
      el.driveAutoSeg.querySelectorAll("[data-drive-auto]").forEach((btn) => {
        btn.classList.toggle("active", btn.getAttribute("data-drive-auto") === valStr);
      });
    }
    if (el.driveFilesSeg) {
      const valStr = st.sync_book_files ? "true" : "false";
      el.driveFilesSeg.querySelectorAll("[data-drive-files]").forEach((btn) => {
        btn.classList.toggle("active", btn.getAttribute("data-drive-files") === valStr);
      });
    }
    if (el.driveAudioFilesSeg) {
      const valStr = st.sync_audio_files ? "true" : "false";
      el.driveAudioFilesSeg.querySelectorAll("[data-drive-audio-files]").forEach((btn) => {
        btn.classList.toggle("active", btn.getAttribute("data-drive-audio-files") === valStr);
      });
    }

    if (el.driveRemoteBooksWrap && el.driveRemoteBooksList) {
      const remoteList = Array.isArray(st.remote_books) ? st.remote_books : [];
      el.driveRemoteBooksWrap.classList.toggle("hidden", remoteList.length === 0);
      el.driveRemoteBooksList.innerHTML = "";
      if (remoteList.length > 0) {
        const frag = document.createDocumentFragment();
        for (const rb of remoteList) {
          const row = document.createElement("div");
          row.className = "drive-remote-item";
          const pct = Math.round(rb.progress?.percent || 0);
          const fmt = String(rb.format || "book").toUpperCase();
          const hasFile = Boolean(rb.drive_file_id && rb.drive_file_id !== "null");
          const isDl = state.driveDownloadingKeys.has(rb.sync_key);
          row.innerHTML = `
            <div class="drive-remote-meta">
              <div class="drive-remote-name">${escapeHtml(rb.title || rb.file_name || "Untitled")}</div>
              <div class="drive-remote-sub">${escapeHtml(rb.author || "Unknown")} · ${fmt} · ${pct}%</div>
            </div>
            ${
              hasFile
                ? `<button class="drive-dl-btn" type="button" ${isDl ? "disabled" : ""}>${
                    isDl ? "DOWNLOADING..." : "DOWNLOAD"
                  }</button>`
                : `<span class="drive-status-badge">METADATA</span>`
            }
          `;
          if (hasFile) {
            const btn = row.querySelector(".drive-dl-btn");
            btn.addEventListener("click", () => {
              if (!isDeviceOnline()) {
                showToast("Internet connection required to download from Google Drive", "error");
                return;
              }
              state.driveDownloadingKeys.add(rb.sync_key);
              renderDriveSyncCard();
              try {
                window.VellumAndroid.driveDownloadBook(
                  rb.drive_file_id,
                  rb.file_name || rb.drive_file_name || "book.epub",
                  rb.sync_key || ""
                );
              } catch (_) {
                state.driveDownloadingKeys.delete(rb.sync_key);
                renderDriveSyncCard();
              }
            });
          }
          frag.appendChild(row);
        }
        el.driveRemoteBooksList.appendChild(frag);
      }
    }
  }

  function triggerDriveSync(quiet = false) {
    if (!hasNativeDriveSync()) return;
    if (!isDeviceOnline()) {
      if (!quiet) showToast("Offline — Google Drive sync will resume when connected", "info");
      return;
    }
    const payloadPrefs = {
      ...state.prefs,
      theme: document.documentElement.getAttribute("data-theme") || "dark",
      layout: state.layout,
    };
    let prefsAt = "";
    try {
      prefsAt = localStorage.getItem(PREFS_UPDATED_AT_KEY) || "";
    } catch (_) {}
    try {
      window.VellumAndroid.driveSyncNow(JSON.stringify(payloadPrefs), prefsAt, Boolean(quiet));
    } catch (_) {}
  }

  function scheduleDriveAutoSync(delayMs = 2400) {
    if (!hasNativeDriveSync()) return;
    if (!state.driveStatus?.signed_in || state.driveStatus.auto_sync === false) return;
    if (!isDeviceOnline()) return;
    if (state.driveAutoSyncTimer) clearTimeout(state.driveAutoSyncTimer);
    state.driveAutoSyncTimer = setTimeout(() => {
      state.driveAutoSyncTimer = null;
      triggerDriveSync(true);
    }, delayMs);
  }

  function clearAllLocalProgressCaches() {
    try {
      const toRemove = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith(PROGRESS_CACHE_PREFIX)) toRemove.push(k);
      }
      toRemove.forEach((k) => localStorage.removeItem(k));
    } catch (_) {}
  }

  window.vellumOnDriveEvent = (ev) => {
    if (!ev || typeof ev !== "object") return;
    if (ev.status) {
      state.driveStatus = ev.status;
      renderDriveSyncCard();
    }

    if (ev.type === "signed_in") {
      showToast("Connected to Google Drive", "success");
      triggerDriveSync(false);
    } else if (ev.type === "signed_out") {
      state.driveDownloadingKeys.clear();
      showToast("Disconnected from Google Drive");
    } else if (ev.type === "auth_error" || ev.type === "sync_error") {
      showToast(ev.error || "Google Drive sync error", "error");
    } else if (ev.type === "book_download_error") {
      state.driveDownloadingKeys.clear();
      renderDriveSyncCard();
      showToast(ev.error || "Could not download book from Google Drive", "error");
    } else if (ev.type === "book_downloaded") {
      if (ev.sync_key) state.driveDownloadingKeys.delete(ev.sync_key);
      clearAllLocalProgressCaches();
      renderDriveSyncCard();
      fetchLibrary();
      showToast(`Downloaded "${ev.file_name || "book"}" from Google Drive`, "success");
    } else if (ev.type === "sync_done") {
      if (ev.prefs && typeof ev.prefs === "object") {
        const { theme, layout, ...readerPrefs } = ev.prefs;
        state.prefs = { ...DEFAULT_PREFS, ...state.prefs, ...readerPrefs };
        try {
          localStorage.setItem(PREFS_KEY, JSON.stringify(state.prefs));
          if (ev.prefs_updated_at) {
            localStorage.setItem(PREFS_UPDATED_AT_KEY, ev.prefs_updated_at);
          }
        } catch (_) {}
        if (theme === "dark" || theme === "light") applyTheme(theme, true);
        if (layout === "list" || layout === "grid") setLayout(layout);
        applyPrefs();
      }
      if ((ev.updated_books || 0) > 0) {
        clearAllLocalProgressCaches();
        fetchLibrary();
      }
      if (!ev.quiet) {
        const parts = [];
        if (ev.updated_books > 0) {
          parts.push(`${ev.updated_books} ${ev.updated_books === 1 ? "book" : "books"} updated`);
        }
        if (ev.uploaded_files > 0) {
          parts.push(`${ev.uploaded_files} ${ev.uploaded_files === 1 ? "file" : "files"} uploaded`);
        }
        showToast(
          parts.length > 0 ? `Synced · ${parts.join(", ")}` : "Google Drive is up to date",
          "success"
        );
      }
    }
  };

  /* ========================================================================
     Discover Public Domain Sources (Offline-First)
     ======================================================================== */

  const COVER_THEME_NAMES = [
    "terracotta",
    "sage",
    "indigo",
    "amber",
    "plum",
    "teal",
    "slate",
    "burgundy",
  ];

  function pickCoverThemeJs(seed) {
    let h = 0;
    const s = String(seed || "book");
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return COVER_THEME_NAMES[h % COVER_THEME_NAMES.length];
  }

  function showDiscoverOfflineState() {
    el.discoverOffline.classList.remove("hidden");
    el.discoverOnline.classList.add("hidden");
  }

  function renderDiscoverTab() {
    el.discoverSection.classList.remove("hidden");
    if (!isDeviceOnline()) {
      showDiscoverOfflineState();
      return;
    }

    el.discoverOffline.classList.add("hidden");
    el.discoverOnline.classList.remove("hidden");

    const src = state.discoverSource;
    const isGutenberg = src === "gutenberg";
    const isOpds = src === "opds";

    el.discoverSearchForm.classList.toggle("hidden", isOpds);
    el.discoverTopicsBar.classList.toggle("hidden", !isGutenberg);
    el.discoverOpdsPanel.classList.toggle("hidden", !isOpds);

    if (isGutenberg) {
      el.discoverSearchInput.placeholder = "Search 70,000+ Project Gutenberg EPUBs...";
      el.discoverSourceNote.textContent = "PROJECT GUTENBERG VIA GUTENDEX · PUBLIC DOMAIN EPUBS";
    } else if (src === "standard-ebooks") {
      el.discoverSearchInput.placeholder = "Filter Standard Ebooks new releases...";
      el.discoverSourceNote.textContent = "STANDARD EBOOKS · CURATED PUBLIC DOMAIN EDITIONS";
    } else if (src === "openlibrary") {
      el.discoverSearchInput.placeholder = "Search Open Library public domain books...";
      el.discoverSourceNote.textContent = "OPEN LIBRARY & INTERNET ARCHIVE · PUBLIC DOMAIN SCANS";
    } else if (src === "librivox") {
      el.discoverSearchInput.placeholder = "Search 18,000+ free LibriVox audiobooks...";
      el.discoverSourceNote.textContent = "LIBRIVOX VIA INTERNET ARCHIVE · PUBLIC DOMAIN AUDIOBOOKS";
    } else {
      el.discoverSourceNote.textContent = "CUSTOM OPDS CATALOGS · OPEN PUBLIC & PERSONAL FEEDS";
    }

    el.discoverTopicsBar.querySelectorAll(".topic-chip").forEach((btn) => {
      btn.classList.toggle("active", (btn.getAttribute("data-topic") || "") === state.discoverTopic);
    });

    if (isOpds) {
      renderOpdsPanel();
      if (state.opdsStack.length === 0) {
        el.discoverResults.innerHTML = "";
        el.discoverError.classList.add("hidden");
        el.discoverLoading.classList.add("hidden");
        el.discoverLoadMoreWrap.classList.add("hidden");
        return;
      }
      const currentFeed = state.opdsStack[state.opdsStack.length - 1];
      const key = `opds:${currentFeed.url}`;
      if (state.discoverLoadedKey !== key) {
        loadDiscoverCatalog(false);
      } else {
        renderDiscoverResults();
      }
      return;
    }

    const key = `${src}|${state.discoverQuery}|${isGutenberg ? state.discoverTopic : ""}`;
    if (state.discoverLoadedKey !== key) {
      state.discoverPage = 1;
      loadDiscoverCatalog(false);
    } else {
      renderDiscoverResults();
    }
  }

  function renderOpdsPanel() {
    const inFeed = state.opdsStack.length > 0;
    el.opdsBackBtn.classList.toggle("hidden", !inFeed);
    el.opdsCurrentLabel.textContent = inFeed
      ? state.opdsStack[state.opdsStack.length - 1].title.toUpperCase()
      : "SAVED OPDS CATALOGS";

    el.discoverOpdsList.classList.toggle("hidden", inFeed);
    el.discoverOpdsSubsections.classList.toggle("hidden", !inFeed || state.opdsSubsections.length === 0);

    if (!inFeed) {
      el.discoverOpdsList.innerHTML = "";
      if (state.opdsFeeds.length === 0) {
        el.discoverOpdsList.innerHTML = `<div class="drawer-empty">No OPDS catalogs added yet. Tap <strong>+ ADD CATALOG</strong> above.</div>`;
        return;
      }
      state.opdsFeeds.forEach((feed, idx) => {
        const row = document.createElement("div");
        row.className = "opds-feed-card";
        row.innerHTML = `
          <button class="opds-feed-main" type="button">
            <div class="opds-feed-name">${escapeHtml(feed.name)}</div>
            <div class="opds-feed-url">${escapeHtml(feed.url)}</div>
          </button>
          <div class="opds-feed-actions">
            <button class="discover-web-btn opds-open-btn" type="button">BROWSE</button>
            <button class="mini-icon-btn opds-del-btn" type="button" aria-label="Remove catalog" title="Remove catalog">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
            </button>
          </div>
        `;
        const openFeed = () => {
          if (!isDeviceOnline()) {
            showDiscoverOfflineState();
            return;
          }
          state.opdsStack = [{ title: feed.name, url: feed.url }];
          state.discoverLoadedKey = "";
          state.opdsSubsections = [];
          renderDiscoverTab();
        };
        row.querySelector(".opds-feed-main").addEventListener("click", openFeed);
        row.querySelector(".opds-open-btn").addEventListener("click", openFeed);
        row.querySelector(".opds-del-btn").addEventListener("click", () => {
          state.opdsFeeds.splice(idx, 1);
          saveOpdsFeeds();
          renderOpdsPanel();
          showToast("Removed OPDS catalog");
        });
        el.discoverOpdsList.appendChild(row);
      });
    } else {
      el.discoverOpdsSubsections.innerHTML = "";
      for (const sub of state.opdsSubsections) {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "opds-feed-card";
        row.innerHTML = `
          <div class="opds-feed-main">
            <div class="opds-feed-name">${escapeHtml(sub.title)}</div>
            ${sub.summary ? `<div class="opds-feed-url">${escapeHtml(sub.summary)}</div>` : ""}
          </div>
          <span class="sheet-meta-badge">OPEN</span>
        `;
        row.addEventListener("click", () => {
          if (!isDeviceOnline()) {
            showDiscoverOfflineState();
            return;
          }
          state.opdsStack.push({ title: sub.title, url: sub.url });
          state.discoverLoadedKey = "";
          state.opdsSubsections = [];
          renderDiscoverTab();
        });
        el.discoverOpdsSubsections.appendChild(row);
      }
    }
  }

  async function loadDiscoverCatalog(append = false) {
    if (!isDeviceOnline()) {
      showDiscoverOfflineState();
      return;
    }
    if (state.discoverLoading) return;

    const src = state.discoverSource;
    const page = append ? state.discoverPage + 1 : 1;
    state.discoverLoading = true;
    el.discoverError.classList.add("hidden");
    if (append) {
      el.discoverLoading.classList.add("hidden");
      el.discoverLoadMoreWrap.classList.add("hidden");
      if (el.discoverLoadingMore) el.discoverLoadingMore.classList.remove("hidden");
    } else {
      if (el.discoverLoadingMore) el.discoverLoadingMore.classList.add("hidden");
      el.discoverLoading.classList.remove("hidden");
      el.discoverLoadingText.textContent = "LOADING CATALOG...";
      el.discoverResults.innerHTML = "";
      el.discoverLoadMoreWrap.classList.add("hidden");
    }

    try {
      let endpoint = "";
      let cacheKey = "";
      if (src === "gutenberg") {
        const params = new URLSearchParams();
        params.set("page", String(page));
        if (state.discoverQuery.trim()) params.set("search", state.discoverQuery.trim());
        if (state.discoverTopic.trim()) params.set("topic", state.discoverTopic.trim());
        endpoint = `/android-discover/gutendex?${params.toString()}`;
        cacheKey = `gutenberg|${state.discoverQuery}|${state.discoverTopic}`;
      } else if (src === "standard-ebooks") {
        const params = new URLSearchParams();
        if (state.discoverQuery.trim()) params.set("q", state.discoverQuery.trim());
        endpoint = `/android-discover/standard-ebooks?${params.toString()}`;
        cacheKey = `standard-ebooks|${state.discoverQuery}|`;
      } else if (src === "openlibrary") {
        const params = new URLSearchParams();
        if (state.discoverQuery.trim()) params.set("q", state.discoverQuery.trim());
        endpoint = `/android-discover/openlibrary?${params.toString()}`;
        cacheKey = `openlibrary|${state.discoverQuery}|`;
      } else if (src === "librivox") {
        const params = new URLSearchParams();
        params.set("page", String(page));
        if (state.discoverQuery.trim()) params.set("q", state.discoverQuery.trim());
        endpoint = `/android-discover/librivox?${params.toString()}`;
        cacheKey = `librivox|${state.discoverQuery}|`;
      } else if (src === "opds") {
        const currentFeed = state.opdsStack[state.opdsStack.length - 1];
        if (!currentFeed) return;
        endpoint = `/android-discover/opds?url=${encodeURIComponent(currentFeed.url)}`;
        cacheKey = `opds:${currentFeed.url}`;
      }

      const res = await fetch(endpoint);
      if (res.status === 503) {
        showDiscoverOfflineState();
        return;
      }
      const data = await res.json();
      if (!res.ok) {
        const msg = data.error || "Failed to load catalog";
        if (msg.startsWith("OFFLINE:")) {
          showDiscoverOfflineState();
          return;
        }
        throw new Error(msg);
      }

      const incoming = Array.isArray(data.books) ? data.books : [];
      state.discoverPage = page;
      state.discoverHasNext = Boolean(data.has_next);
      state.discoverItems = append ? [...state.discoverItems, ...incoming] : incoming;
      state.discoverLoadedKey = cacheKey;

      if (src === "opds") {
        state.opdsSubsections = Array.isArray(data.subsections) ? data.subsections : [];
        if (data.feed_title && state.opdsStack.length > 0) {
          state.opdsStack[state.opdsStack.length - 1].title = data.feed_title;
        }
        renderOpdsPanel();
      }

      if (append) {
        appendDiscoverCards(incoming);
        el.discoverLoadMoreWrap.classList.toggle(
          "hidden",
          !((state.discoverSource === "gutenberg" || state.discoverSource === "librivox") && state.discoverHasNext)
        );
      } else {
        renderDiscoverResults();
      }
    } catch (err) {
      if (!isDeviceOnline()) {
        showDiscoverOfflineState();
        return;
      }
      if (append) {
        showToast(err.message || "Could not load more books", "error");
        el.discoverLoadMoreWrap.classList.toggle(
          "hidden",
          !((state.discoverSource === "gutenberg" || state.discoverSource === "librivox") && state.discoverHasNext)
        );
      } else {
        el.discoverErrorText.textContent = (err.message || "COULD NOT LOAD CATALOG.").toUpperCase();
        el.discoverError.classList.remove("hidden");
      }
    } finally {
      state.discoverLoading = false;
      el.discoverLoading.classList.add("hidden");
      if (el.discoverLoadingMore) el.discoverLoadingMore.classList.add("hidden");
    }
  }

  function createDiscoverCard(book, deferRender = false) {
    const card = document.createElement("article");
    card.className = deferRender ? "discover-card cv-deferred" : "discover-card";
    const theme = pickCoverThemeJs(book.title);
    const importedLocalId = state.discoverImportedMap[book.id] || null;
    const isAudioItem = Boolean(book.is_audio && book.audio_ia);
    const canDownload = Boolean(isAudioItem || book.epub_url || book.pdf_url);
    const actionLabel = importedLocalId
      ? isAudioItem
        ? "LISTEN"
        : "OPEN BOOK"
      : isAudioItem
      ? "GET AUDIO"
      : book.epub_url
      ? "GET EPUB"
      : "GET PDF";

    card.innerHTML = `
      <div class="discover-cover" data-cover="${theme}">
        ${book.cover_url ? `<img src="${escapeAttr(book.cover_url)}" alt="" loading="lazy" decoding="async" onerror="this.remove()" />` : ""}
        <div class="discover-cover-fallback">${escapeHtml(book.title)}</div>
      </div>
      <div class="discover-info">
        <div class="discover-title">${escapeHtml(book.title)}</div>
        <div class="discover-author">${escapeHtml(book.author || "Unknown Author")}</div>
        ${book.meta ? `<div class="discover-meta">${escapeHtml(book.meta)}</div>` : ""}
        ${book.summary ? `<div class="discover-summary">${escapeHtml(book.summary)}</div>` : ""}
        <div class="discover-card-actions">
          ${
            canDownload
              ? `<button class="discover-get-btn${importedLocalId ? " imported" : ""}" type="button">${actionLabel}</button>`
              : ""
          }
          ${
            book.web_url
              ? `<button class="discover-web-btn" type="button">${canDownload ? "DETAILS" : "VIEW SOURCE"}</button>`
              : ""
          }
        </div>
      </div>
    `;

    const getBtn = card.querySelector(".discover-get-btn");
    if (getBtn) {
      getBtn.addEventListener("click", () => {
        const existingId = state.discoverImportedMap[book.id];
        if (existingId) {
          openBook(existingId);
        } else {
          importDiscoverBook(book, getBtn);
        }
      });
    }

    const webBtn = card.querySelector(".discover-web-btn");
    if (webBtn && book.web_url) {
      webBtn.addEventListener("click", () => {
        if (window.VellumAndroid && typeof window.VellumAndroid.openExternalUrl === "function") {
          window.VellumAndroid.openExternalUrl(book.web_url);
        } else {
          window.open(book.web_url, "_blank", "noopener");
        }
      });
    }

    return card;
  }

  function appendDiscoverCards(books) {
    if (!books || books.length === 0) return;
    const existingCount = el.discoverResults.children.length;
    const frag = document.createDocumentFragment();
    books.forEach((book, idx) => {
      frag.appendChild(createDiscoverCard(book, existingCount + idx >= 8));
    });
    el.discoverResults.appendChild(frag);
  }

  function renderDiscoverResults() {
    el.discoverResults.innerHTML = "";
    el.discoverLoadMoreWrap.classList.toggle(
      "hidden",
      !((state.discoverSource === "gutenberg" || state.discoverSource === "librivox") && state.discoverHasNext)
    );

    if (state.discoverItems.length === 0) {
      if (state.discoverSource === "opds" && state.opdsSubsections.length > 0) {
        return;
      }
      el.discoverResults.innerHTML = `<div class="drawer-empty">No public domain books found for this query.</div>`;
      return;
    }

    appendDiscoverCards(state.discoverItems);
  }

  async function importDiscoverBook(book, btn) {
    if (!isDeviceOnline()) {
      showDiscoverOfflineState();
      return;
    }

    const isAudioItem = Boolean(book.is_audio && book.audio_ia);
    if (isAudioItem) {
      btn.disabled = true;
      btn.textContent = "DOWNLOADING...";
      try {
        const params = new URLSearchParams();
        params.set("ia", book.audio_ia);
        params.set("title", book.title || "LibriVox Audiobook");
        if (book.author) params.set("author", book.author);

        const res = await fetch(`/android-discover/import-audio?${params.toString()}`);
        if (res.status === 503) {
          showDiscoverOfflineState();
          return;
        }
        const payload = await res.json();
        if (!res.ok) throw new Error(payload.error || "Audiobook download failed");
        const added = payload.books && payload.books[0];
        if (added && added.id) {
          state.discoverImportedMap[book.id] = added.id;
          btn.classList.add("imported");
          btn.textContent = "LISTEN";
          await fetchLibrary();
          showToast(`Saved audiobook "${added.title}" to Library`, "success");
        } else {
          throw new Error("Could not import downloaded audiobook");
        }
      } catch (err) {
        btn.textContent = "GET AUDIO";
        showToast(err.message || "Audiobook download failed", "error");
      } finally {
        btn.disabled = false;
      }
      return;
    }

    const primaryUrl = book.epub_url || book.pdf_url;
    if (!primaryUrl) return;
    const fallbackPdf = book.epub_url && book.pdf_url ? book.pdf_url : "";

    btn.disabled = true;
    btn.textContent = "DOWNLOADING...";

    try {
      const params = new URLSearchParams();
      params.set("url", primaryUrl);
      if (fallbackPdf) params.set("pdf", fallbackPdf);
      if (book.ia_ids) params.set("ia", book.ia_ids);
      params.set("title", book.title || "Public_Domain_Book");

      const res = await fetch(`/android-discover/import?${params.toString()}`);
      if (res.status === 503) {
        showDiscoverOfflineState();
        return;
      }
      const payload = await res.json();
      if (!res.ok) {
        throw new Error(payload.error || "Download failed");
      }

      const added = payload.books && payload.books[0];
      if (added && added.id) {
        state.discoverImportedMap[book.id] = added.id;
        btn.classList.add("imported");
        btn.textContent = "OPEN BOOK";
        await fetchLibrary();
        showToast(`Saved "${added.title}" to Library`);
      } else {
        throw new Error("Could not import downloaded book");
      }
    } catch (err) {
      btn.textContent = book.epub_url ? "GET EPUB" : "GET PDF";
      showToast(err.message || "Download failed", "error");
    } finally {
      btn.disabled = false;
    }
  }

  /* ========================================================================
     Bottom Sheets & Modals
     ======================================================================== */

  function openAddSheet() {
    if (el.addSheet) el.addSheet.classList.remove("hidden");
  }

  function closeAddSheet() {
    if (el.addSheet) el.addSheet.classList.add("hidden");
  }

  function setGdocsError(msg) {
    if (!el.gdocsErrorMsg) return;
    if (msg) {
      el.gdocsErrorMsg.textContent = msg;
      el.gdocsErrorMsg.classList.remove("hidden");
      if (el.gdocsUrlInput) el.gdocsUrlInput.setAttribute("aria-invalid", "true");
    } else {
      el.gdocsErrorMsg.textContent = "";
      el.gdocsErrorMsg.classList.add("hidden");
      if (el.gdocsUrlInput) el.gdocsUrlInput.removeAttribute("aria-invalid");
    }
  }

  function openGoogleDocsModal(prefillUrl = "") {
    if (!el.gdocsModal) return;
    setGdocsError("");
    el.gdocsUrlInput.value = prefillUrl || "";
    el.gdocsTitleInput.value = "";
    el.gdocsSubmitBtn.disabled = false;
    el.gdocsSubmitBtn.textContent = "IMPORT DOC";
    if (el.gdocsOfflineNotice) {
      el.gdocsOfflineNotice.classList.toggle("hidden", isDeviceOnline());
    }
    if (!el.gdocsModal.open) {
      if (typeof el.gdocsModal.showModal === "function") {
        el.gdocsModal.showModal();
      } else {
        el.gdocsModal.setAttribute("open", "");
      }
    }
    requestAnimationFrame(() => {
      el.gdocsUrlInput.focus();
      if (prefillUrl) {
        el.gdocsUrlInput.select();
      }
    });
  }

  function closeGoogleDocsModal() {
    if (!el.gdocsModal) return;
    if (el.gdocsModal.open) {
      if (typeof el.gdocsModal.close === "function") {
        el.gdocsModal.close();
      } else {
        el.gdocsModal.removeAttribute("open");
      }
    }
  }

  function sanitizeGdocsTitleInput(raw) {
    return String(raw || "")
      .replace(/[\u0000-\u001F\u007F\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF/\\"]/g, "")
      .trim()
      .slice(0, 120);
  }

  function extractCanonicalGoogleLinkClient(rawText) {
    const bounded = String(rawText || "").slice(0, 4096);
    const match = bounded.match(/(?:https?:\/\/)?(?:docs|drive)\.google\.com\/[A-Za-z0-9_./?=&%+-]{1,1024}/i);
    if (!match) return { url: "", error: "" };
    let candidate = match[0].trim().replace(/[.,;)]+$/, "");
    if (candidate.includes("@") || candidate.includes("\\")) {
      return { url: "", error: "Blocked suspicious characters in link." };
    }
    if (/^http:\/\//i.test(candidate)) {
      candidate = "https://" + candidate.slice(7);
    } else if (!/^https:\/\//i.test(candidate)) {
      candidate = "https://" + candidate;
    }
    let parsed;
    try {
      parsed = new URL(candidate);
    } catch (_) {
      return { url: "", error: "Invalid Google Docs URL format." };
    }
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || (parsed.port && parsed.port !== "443")) {
      return { url: "", error: "Only standard HTTPS Google Docs links are allowed." };
    }
    const host = parsed.hostname.toLowerCase();
    if (host === "docs.google.com") {
      if (parsed.pathname.includes("/document/d/e/")) {
        return {
          url: "",
          error:
            "Published web links (/d/e/.../pub) don't support direct export. In Google Docs, tap Share → Copy link (/document/d/...) and try again.",
        };
      }
      const m = parsed.pathname.match(/^\/document\/(?:u\/\d{1,3}\/)?d\/([A-Za-z0-9_-]{10,128})(?:\/.*)?$/);
      if (m) {
        return { url: `https://docs.google.com/document/d/${m[1]}/edit`, error: "" };
      }
      return { url: "", error: "Could not find a Google Docs ID in that link." };
    }
    if (host === "drive.google.com") {
      const m = parsed.pathname.match(/^\/file\/(?:u\/\d{1,3}\/)?d\/([A-Za-z0-9_-]{10,128})(?:\/.*)?$/);
      if (m) {
        return { url: `https://drive.google.com/file/d/${m[1]}/view`, error: "" };
      }
      if (parsed.pathname === "/open" || parsed.pathname === "/uc") {
        const qId = parsed.searchParams.get("id") || "";
        if (/^[A-Za-z0-9_-]{10,128}$/.test(qId)) {
          return { url: `https://drive.google.com/file/d/${qId}/view`, error: "" };
        }
      }
      return { url: "", error: "Could not find a Google Drive file ID in that link." };
    }
    return { url: "", error: "Only docs.google.com or drive.google.com links are allowed." };
  }

  async function pasteGoogleDocsLink() {
    let pasted = "";
    if (window.VellumAndroid && typeof window.VellumAndroid.getClipboardGoogleLink === "function") {
      try {
        pasted = window.VellumAndroid.getClipboardGoogleLink() || "";
      } catch (_) {}
    }
    if (!pasted && navigator.clipboard && typeof navigator.clipboard.readText === "function") {
      try {
        pasted = (await navigator.clipboard.readText()) || "";
      } catch (_) {}
    }
    const { url: canonical } = extractCanonicalGoogleLinkClient(pasted);
    if (canonical) {
      el.gdocsUrlInput.value = canonical;
      setGdocsError("");
      el.gdocsUrlInput.focus();
      showToast("Pasted Google Docs link");
    } else {
      showToast("No valid Google Docs link found on clipboard", "error");
    }
  }

  async function submitGoogleDocsImport() {
    const rawUrl = (el.gdocsUrlInput.value || "").trim();
    const customTitle = sanitizeGdocsTitleInput(el.gdocsTitleInput.value);
    const selectedFmtInput = el.gdocsForm.querySelector('input[name="gdocs_format"]:checked');
    const format = selectedFmtInput ? selectedFmtInput.value : "epub";

    if (!rawUrl) {
      setGdocsError("Please paste a Google Docs link first.");
      el.gdocsUrlInput.focus();
      return;
    }

    const { url: canonicalUrl, error: parseErr } = extractCanonicalGoogleLinkClient(rawUrl);
    if (!canonicalUrl) {
      setGdocsError(
        parseErr ||
          "That doesn't look like a valid Google Docs or Google Drive link (docs.google.com/document/d/...)."
      );
      el.gdocsUrlInput.focus();
      return;
    }
    // Display the sanitized canonical URL so the user always sees the exact link being fetched
    el.gdocsUrlInput.value = canonicalUrl;

    if (!isDeviceOnline()) {
      if (el.gdocsOfflineNotice) el.gdocsOfflineNotice.classList.remove("hidden");
      setGdocsError("Internet connection required to import a Google Doc.");
      return;
    }

    if (!window.VellumAndroid) {
      setGdocsError("Google Docs link import is available in the Vellum Android app.");
      return;
    }

    setGdocsError("");
    el.gdocsSubmitBtn.disabled = true;
    el.gdocsSubmitBtn.textContent = "IMPORTING...";
    el.uploadStatus.classList.remove("hidden");
    el.uploadStatusText.textContent = `IMPORTING GOOGLE DOC (${format.toUpperCase()})...`;

    try {
      const params = new URLSearchParams({ url: canonicalUrl, format });
      if (customTitle) params.set("title", customTitle);
      const res = await fetch(`/android-discover/import-gdoc?${params.toString()}`);
      let payload = {};
      try {
        payload = await res.json();
      } catch (_) {}

      if (!res.ok) {
        throw new Error(payload.error || `Google Docs import failed (HTTP ${res.status})`);
      }

      const added = (payload.books || [])[0];
      if (added) {
        const metaPatch = {};
        if (customTitle) metaPatch.title = customTitle;
        if (state.drillShelf && state.drillShelf.startsWith("group:")) {
          metaPatch.groups = [state.drillShelf.slice(6)];
        }
        if (Object.keys(metaPatch).length > 0) {
          await fetch(`/api/books/${encodeURIComponent(added.id)}/meta`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(metaPatch),
          }).catch(() => {});
        }
      }

      closeGoogleDocsModal();
      await fetchLibrary();
      if (added) {
        const finalTitle = customTitle || added.title;
        showToast(`Imported "${finalTitle}"`, "success");
        await openBook(added.id);
      } else {
        showToast("Imported Google Doc", "success");
      }
    } catch (err) {
      setGdocsError(err.message || "Could not import Google Doc");
      el.gdocsUrlInput.focus();
    } finally {
      el.gdocsSubmitBtn.disabled = false;
      el.gdocsSubmitBtn.textContent = "IMPORT DOC";
      el.uploadStatus.classList.add("hidden");
    }
  }

  function openOptionsSheet() {
    el.sortOptionsGrid.querySelectorAll("[data-sort]").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-sort") === state.sortBy);
    });
    const isCustomGroup = Boolean(state.drillShelf && state.drillShelf.startsWith("group:"));
    el.sheetGroupControls.classList.toggle("hidden", !isCustomGroup);
    el.optionsSheet.classList.remove("hidden");
  }

  function closeOptionsSheet() {
    el.optionsSheet.classList.add("hidden");
  }

  function openBookSheet(book) {
    state.activeBookForSheet = book;
    el.bookSheetCover.setAttribute("data-cover", book.cover_theme);
    el.bookSheetCover.classList.remove("has-cover-img");
    el.bookSheetCover.innerHTML = "";
    attachPdfCoverThumb(el.bookSheetCover, book);
    el.bookSheetTitle.textContent = book.title;
    el.bookSheetSub.textContent = `${book.author} · ${book.format.toUpperCase()} · ${formatBytes(book.file_size_bytes)}`;
    const pct = Math.round(book.progress?.percent || 0);
    const isAudio = book.format === "audio";
    el.bookSheetReadLabel.textContent = isAudio
      ? pct > 0
        ? `Continue Listening (${pct}%)`
        : "Listen to Audiobook"
      : pct > 0
      ? `Continue Reading (${pct}%)`
      : "Read Book";
    if (el.bookSheetAddTracks) {
      el.bookSheetAddTracks.classList.toggle("hidden", !isAudio);
    }
    el.bookSheetFavLabel.textContent = book.favorite ? "Remove from Favorites" : "Add to Favorites";
    if (el.bookSheetProgressLabel) {
      el.bookSheetProgressLabel.textContent = isBookFinished(book)
        ? "Reset Reading Progress"
        : "Mark as Finished";
    }
    el.bookSheet.classList.remove("hidden");
  }

  function openEditBookModal(book) {
    state.editBookId = book.id;
    el.editBookTitleInput.value = book.title || "";
    el.editBookAuthorInput.value = book.author || "";
    el.editBookModal.classList.remove("hidden");
    requestAnimationFrame(() => el.editBookTitleInput.focus());
  }

  function openGotoModal() {
    if (!state.currentBook) return;
    if (state.currentBook.content.format === "audio") {
      switchDrawerTab("toc");
      toggleDrawer(true);
      return;
    }
    const isOrigPdf = state.currentBook.content.format === "pdf" && state.pdfViewMode === "original";
    const isPdf = state.currentBook.content.format === "pdf";
    const total = isOrigPdf
      ? Math.max(1, state.pdfPageCount || state.currentBook.content.chapters.length)
      : Math.max(1, (state.currentBook.content.chapters || []).length);

    if (total <= 1) {
      el.gotoModalTitle.textContent = "Go to Position (%)";
      el.gotoModalDesc.textContent = "Enter a percentage between 0 and 100.";
      el.gotoInput.min = "0";
      el.gotoInput.max = "100";
      el.gotoInput.value = String(computeOverallPercent(computeCurrentScrollFraction()));
    } else {
      const noun = isPdf ? "Page" : "Chapter";
      el.gotoModalTitle.textContent = `Go to ${noun}`;
      el.gotoModalDesc.textContent = `Enter a ${noun.toLowerCase()} number between 1 and ${total}.`;
      el.gotoInput.min = "1";
      el.gotoInput.max = String(total);
      el.gotoInput.value = String(Math.min(total, state.currentChapterIndex + 1));
    }
    el.gotoModal.classList.remove("hidden");
    requestAnimationFrame(() => {
      el.gotoInput.focus();
      el.gotoInput.select();
    });
  }

  function closeBookSheet() {
    el.bookSheet.classList.add("hidden");
    state.activeBookForSheet = null;
  }

  function promptConfirm({ type, idOrName, title, message }) {
    state.pendingConfirm = { type, idOrName };
    el.confirmTitle.textContent = title;
    el.confirmMessage.textContent = message;
    el.confirmModal.classList.remove("hidden");
  }

  function openGroupModal(modeObj) {
    state.groupModalMode = modeObj;
    if (modeObj.mode === "rename") {
      el.groupModalTitle.textContent = "Rename Group";
      el.groupNameInput.value = modeObj.oldName;
    } else {
      el.groupModalTitle.textContent = "Create New Group";
      el.groupNameInput.value = "";
    }
    el.groupModal.classList.remove("hidden");
    requestAnimationFrame(() => el.groupNameInput.focus());
  }

  function openAssignGroupsModal(book) {
    state.assignBookId = book.id;
    state.assignSelectedGroups = new Set(book.groups || []);
    el.assignBookLabel.textContent = book.title;
    el.quickGroupInput.value = "";
    renderAssignGroupsList();
    el.assignGroupsModal.classList.remove("hidden");
  }

  function renderAssignGroupsList() {
    el.assignGroupsList.innerHTML = "";
    const allGroups = Array.from(new Set([...state.groups, ...state.assignSelectedGroups])).sort(
      (a, b) => a.toLowerCase().localeCompare(b.toLowerCase())
    );

    if (allGroups.length === 0) {
      el.assignGroupsList.innerHTML = `<div class="drawer-empty">Create your first group below to organize this book.</div>`;
      return;
    }

    for (const g of allGroups) {
      const checked = Array.from(state.assignSelectedGroups).some(
        (s) => s.toLowerCase() === g.toLowerCase()
      );
      const label = document.createElement("label");
      label.className = `assign-group-option${checked ? " checked" : ""}`;
      label.innerHTML = `
        <input type="checkbox" ${checked ? "checked" : ""} />
        <span class="group-dot" style="background:${colorForGroup(g)}"></span>
        <span>${escapeHtml(g)}</span>
      `;
      const cb = label.querySelector("input");
      cb.addEventListener("change", () => {
        if (cb.checked) {
          state.assignSelectedGroups.add(g);
        } else {
          for (const existing of Array.from(state.assignSelectedGroups)) {
            if (existing.toLowerCase() === g.toLowerCase()) {
              state.assignSelectedGroups.delete(existing);
            }
          }
        }
        label.classList.toggle("checked", cb.checked);
      });
      el.assignGroupsList.appendChild(label);
    }
  }

  /* ========================================================================
     Rendering: Reader
     ======================================================================== */

  function switchToReaderView() {
    closeOptionsSheet();
    closeBookSheet();
    el.libraryView.classList.remove("active");
    el.readerView.classList.add("active");
    syncAudioMiniPlayer();
    syncAndroidReaderState();
  }

  function hasNativeAndroidPdf() {
    return Boolean(
      window.VellumAndroid &&
        typeof window.VellumAndroid.hasNativePdfRenderer === "function" &&
        window.VellumAndroid.hasNativePdfRenderer()
    );
  }

  function resetNativePdfViewer() {
    if (state.pdfObserver) {
      state.pdfObserver.disconnect();
      state.pdfObserver = null;
    }
    if (state.pdfScrollRaf) {
      cancelAnimationFrame(state.pdfScrollRaf);
      state.pdfScrollRaf = 0;
    }
    if (state.pdfZoomRefineTimer) {
      clearTimeout(state.pdfZoomRefineTimer);
      state.pdfZoomRefineTimer = null;
    }
    if (state.pdfFloatingPillTimer) {
      clearTimeout(state.pdfFloatingPillTimer);
      state.pdfFloatingPillTimer = null;
    }
    state.pdfRenderGen += 1;
    state.pdfInFlight = 0;
    state.pdfLoadedBookId = null;
    state.pdfPageCount = 0;
    state.pdfFrames = [];
    state.pdfRatios = [];
    state.pdfPageMeta = [];
    state.pdfLastUiKey = "";
    state.pdfZoom = 100;
    if (el.pdfFloatingPill) {
      el.pdfFloatingPill.classList.remove("visible");
    }
    if (el.nativePdfPages) {
      el.nativePdfPages.classList.remove("pinching", "paged-mode");
      el.nativePdfPages.style.transform = "";
      el.nativePdfPages.style.transformOrigin = "";
      el.nativePdfPages.innerHTML = "";
    }
    if (el.nativePdfScroll) {
      el.nativePdfScroll.classList.remove("zoomed", "paged-mode");
      el.nativePdfScroll.classList.add("fit-width");
    }
  }

  function syncPdfPopoverMode(isOriginalPdf) {
    if (el.readerView) {
      el.readerView.classList.toggle("pdf-original-active", Boolean(isOriginalPdf && hasNativeAndroidPdf()));
    }
    if (el.popoverReflowSettings) {
      el.popoverReflowSettings.classList.toggle("hidden", Boolean(isOriginalPdf));
    }
    if (el.popoverPdfSettings) {
      el.popoverPdfSettings.classList.toggle("hidden", !isOriginalPdf);
    }
  }

  function updatePdfZoomLabels(displayZoom) {
    const label = `${Math.round(displayZoom)}%`;
    if (el.pdfZoomReset) el.pdfZoomReset.textContent = label;
    if (el.pdfPopZoomVal) el.pdfPopZoomVal.textContent = label;
  }

  function applyNativePdfSettings() {
    updatePdfZoomLabels(state.pdfZoom);
    const tone = state.prefs.pdfTone || "day";
    const layout = state.prefs.pdfLayout === "paged" ? "paged" : "scroll";
    const crop = Boolean(state.prefs.pdfCrop);
    const isZoomed = state.pdfZoom > 100;

    if (el.nativePdfScroll) {
      el.nativePdfScroll.classList.toggle("fit-width", !isZoomed);
      el.nativePdfScroll.classList.toggle("zoomed", isZoomed);
      el.nativePdfScroll.classList.toggle("paged-mode", layout === "paged");
    }
    if (el.nativePdfPages) {
      el.nativePdfPages.style.setProperty("--pdf-zoom-width", `${state.pdfZoom}%`);
      el.nativePdfPages.style.setProperty("--pdf-zoom-scale", (state.pdfZoom / 100).toFixed(3));
      el.nativePdfPages.classList.toggle("sepia", tone === "sepia");
      el.nativePdfPages.classList.toggle("inverted", tone === "night");
      el.nativePdfPages.classList.toggle("paged-mode", layout === "paged");
    }
    if (el.pdfToneSeg) {
      el.pdfToneSeg.querySelectorAll("[data-pdf-tone]").forEach((btn) => {
        btn.classList.toggle("active", btn.getAttribute("data-pdf-tone") === tone);
      });
    }
    if (el.pdfTonePopSeg) {
      el.pdfTonePopSeg.querySelectorAll("[data-pdf-tone]").forEach((btn) => {
        btn.classList.toggle("active", btn.getAttribute("data-pdf-tone") === tone);
      });
    }
    if (el.pdfLayoutSeg) {
      el.pdfLayoutSeg.querySelectorAll("[data-pdf-layout]").forEach((btn) => {
        btn.classList.toggle("active", btn.getAttribute("data-pdf-layout") === layout);
      });
    }
    if (el.pdfCropSeg) {
      el.pdfCropSeg.querySelectorAll("[data-pdf-crop]").forEach((btn) => {
        btn.classList.toggle("active", (btn.getAttribute("data-pdf-crop") === "true") === crop);
      });
    }
    if (el.pdfCropBtn) {
      el.pdfCropBtn.classList.toggle("active", crop);
      el.pdfCropBtn.setAttribute("aria-pressed", crop ? "true" : "false");
    }
    if (el.pdfLayoutBtn) {
      el.pdfLayoutBtn.textContent = layout === "paged" ? "PAGE" : "SCROLL";
      el.pdfLayoutBtn.classList.toggle("active", layout === "paged");
    }
  }

  function computePdfBaseRenderWidth() {
    const dpr = Math.min(window.devicePixelRatio || 2, 2.5);
    const raw = Math.round(Math.max(360, window.innerWidth) * dpr);
    const clamped = Math.max(720, Math.min(1560, raw));
    state.pdfBaseRenderWidth = Math.max(720, Math.min(1560, Math.round(clamped / 120) * 120));
    return state.pdfBaseRenderWidth;
  }

  function getDesiredPdfRenderWidth(isNearby) {
    const base = state.pdfBaseRenderWidth || computePdfBaseRenderWidth();
    if (!isNearby || state.pdfZoom <= 105) {
      return base;
    }
    const scaled = Math.round(base * (state.pdfZoom / 100));
    return Math.max(base, Math.min(2640, Math.round(scaled / 120) * 120));
  }

  function showPdfFloatingPill(pageIdx, total) {
    if (!el.pdfFloatingPill || total <= 1) return;
    el.pdfFloatingPill.textContent = `PAGE ${pageIdx + 1} / ${total}`;
    el.pdfFloatingPill.classList.add("visible");
    if (state.pdfFloatingPillTimer) clearTimeout(state.pdfFloatingPillTimer);
    state.pdfFloatingPillTimer = setTimeout(() => {
      if (el.pdfFloatingPill) el.pdfFloatingPill.classList.remove("visible");
      state.pdfFloatingPillTimer = null;
    }, 850);
  }

  function syncPagedPdfActiveFrame() {
    if (state.prefs.pdfLayout !== "paged" || !state.pdfFrames.length) return;
    const activeIdx = Math.max(0, Math.min(state.currentChapterIndex, state.pdfFrames.length - 1));
    for (let i = 0; i < state.pdfFrames.length; i++) {
      state.pdfFrames[i].classList.toggle("active-paged", i === activeIdx);
    }
  }

  function getFrameScrollTop(frame) {
    const scrollRect = el.nativePdfScroll.getBoundingClientRect();
    const frameRect = frame.getBoundingClientRect();
    return el.nativePdfScroll.scrollTop + (frameRect.top - scrollRect.top);
  }

  function getPdfScrollTopInset() {
    if (state.prefs.pdfLayout === "paged") return 0;
    if (state.immersiveReader) return 10;
    return 104;
  }

  function findPdfFrameIndexAtY(clientY) {
    const frames = state.pdfFrames;
    const n = frames.length;
    if (n === 0) return 0;
    if (state.prefs.pdfLayout === "paged") {
      return Math.max(0, Math.min(state.currentChapterIndex, n - 1));
    }

    let lo = 0;
    let hi = n - 1;
    let ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const rect = frames[mid].getBoundingClientRect();
      if (rect.top <= clientY) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  }

  function evictDistantPdfPages(curIdx) {
    const isPaged = state.prefs.pdfLayout === "paged";
    const keepRadius = isPaged ? 5 : 10;
    const frames = state.pdfFrames;
    const metas = state.pdfPageMeta;
    for (let i = 0; i < frames.length; i++) {
      if (Math.abs(i - curIdx) <= keepRadius) continue;
      const meta = metas[i];
      if (!meta || meta.loadedWidth === 0) continue;
      const frame = frames[i];
      const img = frame.querySelector("img");
      if (img) {
        img.classList.add("loading");
        img.removeAttribute("src");
      }
      const ph = frame.querySelector(".pdf-page-placeholder");
      if (ph) ph.classList.remove("hidden");
      meta.loadedWidth = 0;
      meta.url = "";
    }
  }

  function schedulePdfPageWindow(allowUpgrade = false) {
    if (!state.currentBook || state.pdfViewMode !== "original" || !state.pdfPageCount) return;
    if (allowUpgrade) {
      state.pdfAllowUpgrade = true;
    }
    evictDistantPdfPages(state.currentChapterIndex);
    pumpPdfRenderQueue();
  }

  function pumpPdfRenderQueue() {
    const MAX_CONCURRENT = 2;
    if (!state.currentBook || state.pdfViewMode !== "original" || !state.pdfPageCount) return;
    if (state.pdfInFlight >= MAX_CONCURRENT) return;

    const bookId = state.pdfLoadedBookId;
    const total = state.pdfPageCount;
    const cur = Math.max(0, Math.min(state.currentChapterIndex, total - 1));
    const isPaged = state.prefs.pdfLayout === "paged";
    const crop = Boolean(state.prefs.pdfCrop);
    const allowUpgrade = Boolean(state.pdfAllowUpgrade);
    const offsets = isPaged
      ? [0, 1, -1, 2, -2]
      : [0, 1, -1, 2, 3, -2, 4, -3, 5];

    while (state.pdfInFlight < MAX_CONCURRENT) {
      let nextIdx = -1;
      let nextWidth = 0;

      for (const off of offsets) {
        const idx = cur + off;
        if (idx < 0 || idx >= total) continue;
        const meta = state.pdfPageMeta[idx];
        if (!meta || meta.pending) continue;

        const isNearby = Math.abs(off) <= 1;
        const desiredW = getDesiredPdfRenderWidth(isNearby);
        const needsInitial = meta.loadedWidth === 0 || meta.loadedCrop !== crop;
        const needsSharpen = allowUpgrade && isNearby && desiredW > meta.loadedWidth + 120;

        if (needsInitial || needsSharpen) {
          nextIdx = idx;
          nextWidth = desiredW;
          break;
        }
      }

      if (nextIdx === -1) {
        state.pdfAllowUpgrade = false;
        break;
      }

      loadSinglePdfPage(bookId, nextIdx, nextWidth, crop, state.pdfRenderGen);
    }
  }

  function loadSinglePdfPage(bookId, pageIdx, widthPx, crop, gen) {
    const meta = state.pdfPageMeta[pageIdx];
    const frame = state.pdfFrames[pageIdx];
    if (!meta || !frame) return;

    meta.pending = true;
    state.pdfInFlight += 1;

    const url = `/android-pdf/${encodeURIComponent(bookId)}/page/${pageIdx}?w=${widthPx}${crop ? "&crop=1" : ""}`;
    const loader = new Image();
    loader.decoding = "async";

    const finish = () => {
      meta.pending = false;
      state.pdfInFlight = Math.max(0, state.pdfInFlight - 1);
      if (gen === state.pdfRenderGen && state.pdfLoadedBookId === bookId) {
        pumpPdfRenderQueue();
      }
    };

    const commitDecoded = () => {
      if (gen !== state.pdfRenderGen || state.pdfLoadedBookId !== bookId) {
        finish();
        return;
      }
      const keepRadius = state.prefs.pdfLayout === "paged" ? 5 : 10;
      if (Math.abs(pageIdx - state.currentChapterIndex) > keepRadius) {
        finish();
        return;
      }

      const img = frame.querySelector("img");
      if (img) {
        if (loader.naturalWidth > 0 && loader.naturalHeight > 0) {
          const newRatio = loader.naturalHeight / loader.naturalWidth;
          const prevRatio = state.pdfRatios[pageIdx] || 1.414;
          if (Math.abs(newRatio - prevRatio) / prevRatio > 0.012) {
            const isScroll = state.prefs.pdfLayout !== "paged";
            const scrollRect = isScroll ? el.nativePdfScroll.getBoundingClientRect() : null;
            const prevRect = isScroll ? frame.getBoundingClientRect() : null;
            const aboveViewport = Boolean(isScroll && prevRect && prevRect.bottom < scrollRect.top + 4);
            const oldH = prevRect ? prevRect.height : 0;

            state.pdfRatios[pageIdx] = newRatio;
            const invRatio = (loader.naturalWidth / loader.naturalHeight).toFixed(4);
            frame.style.aspectRatio = `${loader.naturalWidth} / ${loader.naturalHeight}`;
            frame.style.setProperty("--page-inv-ratio", invRatio);

            if (aboveViewport && oldH > 0) {
              const newH = frame.getBoundingClientRect().height;
              const delta = newH - oldH;
              if (Math.abs(delta) > 0.5) {
                el.nativePdfScroll.scrollTop += delta;
              }
            }
          }
        }

        img.src = url;
        img.classList.remove("loading");
      }

      const ph = frame.querySelector(".pdf-page-placeholder");
      if (ph) ph.classList.add("hidden");
      meta.loadedWidth = widthPx;
      meta.loadedCrop = crop;
      meta.url = url;
      finish();
    };

    loader.onload = () => {
      if (typeof loader.decode === "function") {
        loader.decode().then(commitDecoded, commitDecoded);
      } else {
        commitDecoded();
      }
    };
    loader.onerror = () => {
      if (gen === state.pdfRenderGen && state.pdfLoadedBookId === bookId && meta.loadedWidth === 0) {
        const ph = frame.querySelector(".pdf-page-placeholder");
        if (ph) ph.textContent = `PAGE ${pageIdx + 1} UNAVAILABLE`;
      }
      finish();
    };
    loader.src = url;
  }

  function commitPdfZoom(nextZoom, srcFocalX, srcFocalY, dstFocalX, dstFocalY, refineDelayMs = 180) {
    if (!state.currentBook || state.pdfViewMode !== "original" || !state.pdfPageCount) return;
    const clampedZoom = Math.round(Math.min(300, Math.max(100, nextZoom)));
    const scrollEl = el.nativePdfScroll;
    const scrollRect = scrollEl.getBoundingClientRect();

    const sX = typeof srcFocalX === "number" ? srcFocalX : scrollRect.left + scrollRect.width / 2;
    const sY = typeof srcFocalY === "number" ? srcFocalY : scrollRect.top + scrollRect.height / 2;
    const dX = typeof dstFocalX === "number" ? dstFocalX : sX;
    const dY = typeof dstFocalY === "number" ? dstFocalY : sY;

    const isPaged = state.prefs.pdfLayout === "paged";
    const anchorIdx = isPaged ? state.currentChapterIndex : findPdfFrameIndexAtY(sY);
    const anchorFrame = state.pdfFrames[anchorIdx] || state.pdfFrames[state.currentChapterIndex];

    let u = 0.5;
    let v = 0.5;
    if (anchorFrame) {
      const fr = anchorFrame.getBoundingClientRect();
      if (fr.width > 0) u = Math.min(1, Math.max(0, (sX - fr.left) / fr.width));
      if (fr.height > 0) v = Math.min(1, Math.max(0, (sY - fr.top) / fr.height));
    }

    state.pdfZoom = clampedZoom;
    applyNativePdfSettings();

    if (anchorFrame) {
      const relX = dX - scrollRect.left;
      const relY = dY - scrollRect.top;
      if (clampedZoom <= 100) {
        scrollEl.scrollLeft = 0;
        if (isPaged) {
          scrollEl.scrollTop = 0;
        } else {
          const nr = anchorFrame.getBoundingClientRect();
          const newTopInScroll = scrollEl.scrollTop + (nr.top - scrollRect.top);
          scrollEl.scrollTop = Math.max(0, Math.round(newTopInScroll + v * nr.height - relY));
        }
      } else {
        const nr = anchorFrame.getBoundingClientRect();
        const newTopInScroll = scrollEl.scrollTop + (nr.top - scrollRect.top);
        const newLeftInScroll = scrollEl.scrollLeft + (nr.left - scrollRect.left);
        scrollEl.scrollTop = Math.max(0, Math.round(newTopInScroll + v * nr.height - relY));
        scrollEl.scrollLeft = Math.max(0, Math.round(newLeftInScroll + u * nr.width - relX));
      }
    }

    if (state.pdfZoomRefineTimer) clearTimeout(state.pdfZoomRefineTimer);
    if (clampedZoom > 110) {
      state.pdfZoomRefineTimer = setTimeout(() => {
        state.pdfZoomRefineTimer = null;
        schedulePdfPageWindow(true);
      }, refineDelayMs);
    }
    updateNativePdfStatus(false);
  }

  function setPdfLayoutMode(nextLayout) {
    const normalized = nextLayout === "paged" ? "paged" : "scroll";
    if (state.prefs.pdfLayout === normalized) return;
    state.prefs.pdfLayout = normalized;
    savePrefs();
    state.pdfZoom = 100;
    applyNativePdfSettings();

    if (state.currentBook && state.pdfViewMode === "original" && state.pdfPageCount > 0) {
      if (normalized === "paged") {
        syncPagedPdfActiveFrame();
        el.nativePdfScroll.scrollTop = 0;
        el.nativePdfScroll.scrollLeft = 0;
      } else {
        state.pdfFrames.forEach((f) => f.classList.remove("active-paged"));
        requestAnimationFrame(() => {
          scrollToPdfPage(state.currentChapterIndex, 0, false);
        });
      }
      state.pdfLastUiKey = "";
      updateNativePdfStatus(true);
      schedulePdfPageWindow(true);
      saveProgressNow(false);
    }
  }

  function setPdfCropMargins(nextCrop) {
    const val = Boolean(nextCrop);
    if (Boolean(state.prefs.pdfCrop) === val) return;
    state.prefs.pdfCrop = val;
    savePrefs();
    applyNativePdfSettings();

    if (state.currentBook && state.pdfViewMode === "original" && state.pdfPageCount > 0) {
      state.pdfRenderGen += 1;
      state.pdfInFlight = 0;
      for (let i = 0; i < state.pdfPageMeta.length; i++) {
        state.pdfPageMeta[i].pending = false;
      }
      schedulePdfPageWindow(true);
      showToast(val ? "Auto-cropping white PDF margins" : "Showing original PDF margins");
    }
  }

  function scrollToPdfPage(pageIndex, scrollFraction = 0, smooth = false) {
    if (!state.pdfPageCount || !state.pdfFrames.length) return;
    const target = Math.max(0, Math.min(pageIndex, state.pdfPageCount - 1));
    const prev = state.currentChapterIndex;
    state.currentChapterIndex = target;

    if (state.prefs.pdfLayout === "paged") {
      if (state.pdfZoom > 100) {
        state.pdfZoom = 100;
        applyNativePdfSettings();
      }
      syncPagedPdfActiveFrame();
      el.nativePdfScroll.scrollTop = 0;
      el.nativePdfScroll.scrollLeft = 0;
      state.pdfLastUiKey = "";
      updateNativePdfStatus(true);
      schedulePdfPageWindow(true);
      return;
    }

    const targetFrame = state.pdfFrames[target];
    if (targetFrame) {
      const topOffset = getFrameScrollTop(targetFrame);
      const inset = getPdfScrollTopInset();
      const intraOffset = Math.round((scrollFraction || 0) * targetFrame.getBoundingClientRect().height);
      const useSmooth = Boolean(smooth && Math.abs(target - prev) <= 2);
      const destTop = Math.max(0, topOffset - inset + intraOffset);
      if (useSmooth) {
        el.nativePdfScroll.scrollTo({ top: destTop, behavior: "smooth" });
      } else {
        el.nativePdfScroll.scrollTop = destTop;
      }
    }
    state.pdfLastUiKey = "";
    updateNativePdfStatus(true);
    schedulePdfPageWindow(false);
  }

  async function renderNativePdf(content) {
    el.originalPdfFrame.classList.add("hidden");
    el.nativePdfBar.classList.remove("hidden");
    el.nativePdfScroll.classList.remove("hidden");
    syncPdfPopoverMode(true);
    applyNativePdfSettings();

    if (state.pdfLoadedBookId === content.id && state.pdfPageCount > 0) {
      syncPagedPdfActiveFrame();
      scrollToPdfPage(state.currentChapterIndex, state.pendingRestoreScrollFrac || 0, false);
      state.isRestoringPosition = false;
      state.pendingRestoreScrollFrac = 0;
      return;
    }

    resetNativePdfViewer();
    applyNativePdfSettings();
    el.nativePdfPages.innerHTML = `<div class="drawer-empty">Preparing PDF pages...</div>`;

    try {
      const res = await fetch(`/android-pdf/${encodeURIComponent(content.id)}/info`);
      const info = await res.json();
      if (!res.ok) throw new Error(info.error || "Failed to load PDF");
      if (!state.currentBook || state.currentBook.content.id !== content.id) return;

      const pageCount = Math.max(0, Number(info.page_count) || 0);
      const defaultRatio = Number(info.aspect_ratio) || 1.414;
      const ratiosArr = Array.isArray(info.ratios) ? info.ratios : [];
      if (pageCount === 0) {
        el.nativePdfPages.innerHTML = `<div class="drawer-empty">This PDF has no renderable pages.</div>`;
        return;
      }

      state.pdfLoadedBookId = content.id;
      state.pdfPageCount = pageCount;
      state.pdfFrames = new Array(pageCount);
      state.pdfRatios = new Array(pageCount);
      state.pdfPageMeta = new Array(pageCount);
      computePdfBaseRenderWidth();
      el.nativePdfPages.innerHTML = "";

      const frag = document.createDocumentFragment();
      for (let i = 0; i < pageCount; i++) {
        const ratio = Number(ratiosArr[i]) || defaultRatio;
        const invRatio = (1 / ratio).toFixed(4);
        state.pdfRatios[i] = ratio;
        state.pdfPageMeta[i] = { loadedWidth: 0, loadedCrop: false, pending: false, url: "" };

        const frame = document.createElement("div");
        frame.className = "pdf-page-frame";
        frame.dataset.pdfPage = String(i);
        frame.style.aspectRatio = invRatio;
        frame.style.setProperty("--page-inv-ratio", invRatio);
        frame.innerHTML = `
          <div class="pdf-page-placeholder">PAGE ${i + 1}</div>
          <img class="loading" alt="Page ${i + 1}" decoding="async" />
          <span class="pdf-page-num-tag">${i + 1} / ${pageCount}</span>
        `;
        state.pdfFrames[i] = frame;
        frag.appendChild(frame);
      }
      el.nativePdfPages.appendChild(frag);

      const targetPage = Math.max(0, Math.min(state.currentChapterIndex, pageCount - 1));
      const restoreFrac = state.pendingRestoreScrollFrac || 0;
      state.currentChapterIndex = targetPage;
      state.isRestoringPosition = true;

      if (state.prefs.pdfLayout === "paged") {
        syncPagedPdfActiveFrame();
        el.nativePdfScroll.scrollTop = 0;
        el.nativePdfScroll.scrollLeft = 0;
        updateNativePdfStatus(false);
        schedulePdfPageWindow(true);
        setTimeout(() => {
          state.isRestoringPosition = false;
          state.pendingRestoreScrollFrac = 0;
        }, 120);
      } else {
        // Scroll to exact saved page + sub-page offset BEFORE scheduling renders so saved page renders FIRST!
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            if (state.pdfLoadedBookId !== content.id) return;
            const targetFrame = state.pdfFrames[targetPage];
            if (targetFrame) {
              const topOffset = getFrameScrollTop(targetFrame);
              const inset = getPdfScrollTopInset();
              const intraOffset = Math.round(restoreFrac * targetFrame.getBoundingClientRect().height);
              el.nativePdfScroll.scrollTop = Math.max(0, topOffset - inset + intraOffset);
            } else {
              el.nativePdfScroll.scrollTop = 0;
            }
            updateNativePdfStatus(false);
            schedulePdfPageWindow(false);
            setTimeout(() => {
              state.isRestoringPosition = false;
              state.pendingRestoreScrollFrac = 0;
            }, 220);
          });
        });
      }
    } catch (err) {
      state.isRestoringPosition = false;
      el.nativePdfPages.innerHTML = `<div class="drawer-empty">Could not render PDF: ${escapeHtml(err.message || "Unknown error")}</div>`;
      showToast(err.message || "Could not render PDF", "error");
    }
  }

  function updateNativePdfStatus(showPill = false) {
    if (!state.currentBook || state.pdfViewMode !== "original" || !state.pdfPageCount) return;
    const prevPage = state.currentChapterIndex;

    if (state.prefs.pdfLayout !== "paged") {
      const scrollRect = el.nativePdfScroll.getBoundingClientRect();
      const probeY = scrollRect.top + getPdfScrollTopInset() + Math.min(90, scrollRect.height * 0.18);
      const detected = findPdfFrameIndexAtY(probeY);
      state.currentChapterIndex = Math.max(0, Math.min(detected, state.pdfPageCount - 1));
    }

    const scrollFrac = computeCurrentScrollFraction();
    const pct = computeOverallPercent(scrollFrac);
    const uiKey = `${state.currentChapterIndex}:${pct}:${state.pdfPageCount}`;
    const pageChanged = state.currentChapterIndex !== prevPage;

    if (uiKey !== state.pdfLastUiKey) {
      state.pdfLastUiKey = uiKey;
      el.readerChapterSubtitle.textContent = `PAGE ${state.currentChapterIndex + 1} OF ${state.pdfPageCount} · ORIGINAL PDF`;
      updateFooterAndBar(pct);
      if (pageChanged) {
        updateActiveTocHighlight();
      }
    }

    if (showPill || pageChanged) {
      showPdfFloatingPill(state.currentChapterIndex, state.pdfPageCount);
    }
    if (pageChanged) {
      schedulePdfPageWindow(false);
    }
  }

  /* ========================================================================
     Audiobook Playback Engine & Persistent Mini-Player
     ======================================================================== */

  const AUDIO_SPEEDS = [0.75, 1.0, 1.25, 1.5, 1.75, 2.0];
  const AUDIO_SLEEP_STEPS = [0, 15, 30, 45, 60, -1]; // minutes; -1 = end of chapter

  function getAudioDurationForTrack(book, trackIdx) {
    const tracks = book?.content?.audio_tracks || [];
    const track = tracks[trackIdx];
    const elDur =
      state.audioBook &&
      state.audioBook.summary.id === book?.summary?.id &&
      state.audioTrackIndex === trackIdx &&
      Number.isFinite(el.audioEl.duration) &&
      el.audioEl.duration > 0
        ? el.audioEl.duration
        : 0;
    return elDur || (track ? Number(track.duration_secs) || 0 : 0);
  }

  function getAudioActiveChapter(book, trackIdx, currentSecs) {
    const chapters = book?.content?.audio_chapters || [];
    if (chapters.length === 0) return null;
    let active = null;
    for (const ch of chapters) {
      if (ch.track_index === trackIdx && ch.start_secs <= currentSecs + 0.4) {
        active = ch;
      }
    }
    if (!active) {
      active = chapters.find((ch) => ch.track_index === trackIdx) || chapters[0];
    }
    return active;
  }

  function computeAudioProgressMetrics(book, trackIdx, currentSecs) {
    const tracks = book?.content?.audio_tracks || [];
    const trackDur = getAudioDurationForTrack(book, trackIdx);
    const clampedSecs = trackDur > 0 ? Math.min(trackDur, Math.max(0, currentSecs)) : Math.max(0, currentSecs);
    const trackFrac = trackDur > 0 ? Math.min(1, Math.max(0, clampedSecs / trackDur)) : 0;

    let totalDur = 0;
    let elapsedTotal = 0;
    for (let i = 0; i < tracks.length; i++) {
      const d = getAudioDurationForTrack(book, i);
      totalDur += d;
      if (i < trackIdx) elapsedTotal += d;
      else if (i === trackIdx) elapsedTotal += clampedSecs;
    }

    let percent = 0;
    if (totalDur > 0) {
      percent = Math.min(100, Math.max(0, Math.round((elapsedTotal / totalDur) * 100)));
    } else if (tracks.length > 0) {
      percent = Math.min(100, Math.max(0, Math.round(((trackIdx + trackFrac) / tracks.length) * 100)));
    }
    return { trackDur, clampedSecs, trackFrac, totalDur, elapsedTotal, percent };
  }

  async function openAudioBookSession(payload, startTrackIdx, startFrac) {
    const tracks = payload.content.audio_tracks || [];
    if (tracks.length === 0) {
      showToast("This audiobook has no playable audio tracks.", "error");
      return;
    }

    const sameBookAlreadyLoaded =
      state.audioBook && state.audioBook.summary.id === payload.summary.id && el.audioEl.src;

    if (sameBookAlreadyLoaded) {
      state.audioBook = payload;
      state.currentChapterIndex = state.audioTrackIndex;
      updateAudioPlayerUI();
      syncAudioMiniPlayer();
      return;
    }

    // Save progress of any previous audiobook before switching
    if (state.audioBook && state.audioBook.summary.id !== payload.summary.id) {
      await saveAudioProgressNow(true);
    }

    clearAudioSleepTimer();
    state.audioBook = payload;
    const safeTrack = Math.max(0, Math.min(startTrackIdx || 0, tracks.length - 1));
    const trackDur = Number(tracks[safeTrack]?.duration_secs) || 0;
    const seekSecs = startFrac > 0 && trackDur > 0 ? startFrac * trackDur : null;
    state.audioPendingSeekSecs = seekSecs;
    state.audioPendingSeekFrac = seekSecs === null && startFrac > 0 ? startFrac : null;
    state.audioAutoPlayOnLoad = false;

    loadAudioTrack(safeTrack, false);
    syncAudioMediaSession();
    syncAudioMiniPlayer();
  }

  function loadAudioTrack(trackIdx, autoPlay = true, explicitSeekSecs = null) {
    if (!state.audioBook) return;
    const tracks = state.audioBook.content.audio_tracks || [];
    if (trackIdx < 0 || trackIdx >= tracks.length) return;

    state.audioTrackIndex = trackIdx;
    if (state.currentBook && state.currentBook.summary.id === state.audioBook.summary.id) {
      state.currentChapterIndex = trackIdx;
    }

    if (typeof explicitSeekSecs === "number") {
      state.audioPendingSeekSecs = Math.max(0, explicitSeekSecs);
      state.audioPendingSeekFrac = null;
    }
    state.audioAutoPlayOnLoad = Boolean(autoPlay);

    const bookId = state.audioBook.summary.id;
    const url = `/api/books/${encodeURIComponent(bookId)}/audio/${trackIdx}`;
    const alreadySameTrack = el.audioEl.dataset.trackUrl === url;

    if (alreadySameTrack && el.audioEl.readyState >= 1) {
      if (typeof state.audioPendingSeekSecs === "number") {
        el.audioEl.currentTime = state.audioPendingSeekSecs;
        state.audioPendingSeekSecs = null;
      }
      el.audioEl.playbackRate = Number(state.prefs.audioSpeed) || 1.0;
      if (autoPlay) {
        el.audioEl.play().catch(() => {});
      }
      updateAudioPlayerUI();
      updateActiveTocHighlight();
      return;
    }

    el.audioEl.dataset.trackUrl = url;
    el.audioEl.src = url;
    el.audioEl.load();
    el.audioEl.playbackRate = Number(state.prefs.audioSpeed) || 1.0;
    updateAudioPlayerUI();
    updateActiveTocHighlight();
  }

  function toggleAudioPlayPause() {
    if (!state.audioBook) return;
    if (!el.audioEl.src) {
      loadAudioTrack(state.audioTrackIndex, true);
      return;
    }
    if (el.audioEl.paused) {
      el.audioEl.playbackRate = Number(state.prefs.audioSpeed) || 1.0;
      el.audioEl.play().catch((err) => {
        showToast(err?.message || "Unable to start audio playback", "error");
      });
    } else {
      el.audioEl.pause();
    }
  }

  function skipAudioSeconds(deltaSecs) {
    if (!state.audioBook) return;
    const dur = getAudioDurationForTrack(state.audioBook, state.audioTrackIndex);
    const cur = Number(el.audioEl.currentTime) || 0;
    const next = cur + deltaSecs;

    if (next < 0 && state.audioTrackIndex > 0) {
      const prevDur = getAudioDurationForTrack(state.audioBook, state.audioTrackIndex - 1);
      const target = Math.max(0, prevDur + next);
      loadAudioTrack(state.audioTrackIndex - 1, !el.audioEl.paused, target);
      saveAudioProgressNow(false);
      return;
    }
    if (dur > 0 && next >= dur && state.audioTrackIndex < (state.audioBook.content.audio_tracks || []).length - 1) {
      loadAudioTrack(state.audioTrackIndex + 1, !el.audioEl.paused, Math.max(0, next - dur));
      saveAudioProgressNow(false);
      return;
    }
    el.audioEl.currentTime = dur > 0 ? Math.min(dur - 0.1, Math.max(0, next)) : Math.max(0, next);
    updateAudioPlayerUI();
    saveAudioProgressNow(false);
  }

  function jumpToAudioChapter(ch) {
    if (!state.audioBook || !ch) return;
    const shouldPlay = !el.audioEl.paused || true;
    loadAudioTrack(ch.track_index, shouldPlay, ch.start_secs || 0);
    saveAudioProgressNow(false);
  }

  function stepAudioChapter(dir) {
    if (!state.audioBook) return;
    const chapters = state.audioBook.content.audio_chapters || [];
    if (chapters.length === 0) return;
    const curSecs = Number(el.audioEl.currentTime) || 0;
    const active = getAudioActiveChapter(state.audioBook, state.audioTrackIndex, curSecs);
    const curIdx = active ? active.index : 0;

    // If going backward and more than 4s into current chapter, restart current chapter first
    if (dir < 0 && active && curSecs - active.start_secs > 4) {
      el.audioEl.currentTime = active.start_secs;
      updateAudioPlayerUI();
      saveAudioProgressNow(false);
      return;
    }

    const nextIdx = Math.max(0, Math.min(chapters.length - 1, curIdx + dir));
    if (nextIdx !== curIdx) {
      loadAudioTrack(chapters[nextIdx].track_index, !el.audioEl.paused, chapters[nextIdx].start_secs || 0);
      saveAudioProgressNow(false);
    }
  }

  function cycleAudioSpeed() {
    const cur = Number(state.prefs.audioSpeed) || 1.0;
    const idx = AUDIO_SPEEDS.findIndex((s) => Math.abs(s - cur) < 0.01);
    const next = AUDIO_SPEEDS[(idx + 1) % AUDIO_SPEEDS.length];
    state.prefs.audioSpeed = next;
    savePrefs();
    el.audioEl.playbackRate = next;
    updateAudioPlayerUI();
    showToast(`Playback speed ${next.toFixed(next % 1 === 0 ? 1 : 2).replace(/0$/, "")}×`);
  }

  function clearAudioSleepTimer() {
    state.audioSleepEndTime = 0;
    if (state.audioSleepTimer) {
      clearInterval(state.audioSleepTimer);
      state.audioSleepTimer = null;
    }
    updateAudioSleepButton();
  }

  function cycleAudioSleepTimer() {
    let curStepIdx = 0;
    if (state.audioSleepEndTime === -1) {
      curStepIdx = AUDIO_SLEEP_STEPS.length - 1;
    } else if (state.audioSleepEndTime > Date.now()) {
      const remMin = Math.ceil((state.audioSleepEndTime - Date.now()) / 60000);
      curStepIdx = AUDIO_SLEEP_STEPS.findIndex((m) => m > 0 && remMin <= m);
      if (curStepIdx < 0) curStepIdx = 1;
    }
    const nextVal = AUDIO_SLEEP_STEPS[(curStepIdx + 1) % AUDIO_SLEEP_STEPS.length];
    clearAudioSleepTimer();

    if (nextVal === 0) {
      showToast("Sleep timer off");
    } else if (nextVal === -1) {
      state.audioSleepEndTime = -1;
      showToast("Sleep timer: end of current track");
    } else {
      state.audioSleepEndTime = Date.now() + nextVal * 60 * 1000;
      state.audioSleepTimer = setInterval(() => {
        if (state.audioSleepEndTime > 0 && Date.now() >= state.audioSleepEndTime) {
          clearAudioSleepTimer();
          if (!el.audioEl.paused) {
            el.audioEl.pause();
            showToast("Sleep timer finished — playback paused");
          }
        } else {
          updateAudioSleepButton();
        }
      }, 1000);
      showToast(`Sleep timer set for ${nextVal} minutes`);
    }
    updateAudioSleepButton();
  }

  function updateAudioSleepButton() {
    if (!el.audioSleepBtn) return;
    if (state.audioSleepEndTime === -1) {
      el.audioSleepBtn.textContent = "END CH";
      el.audioSleepBtn.classList.add("active");
    } else if (state.audioSleepEndTime > Date.now()) {
      const remSecs = Math.max(0, Math.ceil((state.audioSleepEndTime - Date.now()) / 1000));
      el.audioSleepBtn.textContent = formatDurationClock(remSecs);
      el.audioSleepBtn.classList.add("active");
    } else {
      el.audioSleepBtn.textContent = "SLEEP OFF";
      el.audioSleepBtn.classList.remove("active");
    }
  }

  async function saveAudioProgressNow(keepalive = false) {
    if (!state.audioBook) return;
    const bookId = state.audioBook.summary.id;
    const curSecs = Number(el.audioEl.currentTime) || 0;
    const { trackFrac, percent } = computeAudioProgressMetrics(
      state.audioBook,
      state.audioTrackIndex,
      curSecs
    );

    saveLocalProgressCache(bookId, {
      chapter_index: state.audioTrackIndex,
      scroll_fraction: trackFrac,
      percent,
      view_mode: "audio",
    });

    try {
      const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/progress`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        keepalive: Boolean(keepalive),
        body: JSON.stringify({
          chapter_index: state.audioTrackIndex,
          scroll_fraction: trackFrac,
          percent,
          view_mode: "audio",
        }),
      });
      if (res.ok) {
        const updatedSummary = await res.json();
        if (state.audioBook && state.audioBook.summary.id === bookId) {
          state.audioBook.summary = updatedSummary;
        }
        if (state.currentBook && state.currentBook.summary.id === bookId) {
          state.currentBook.summary = updatedSummary;
        }
      }
    } catch (_) {}
  }

  async function addAudioBookmark() {
    if (!state.audioBook) return;
    const curSecs = Number(el.audioEl.currentTime) || 0;
    const { trackFrac } = computeAudioProgressMetrics(state.audioBook, state.audioTrackIndex, curSecs);
    const activeCh = getAudioActiveChapter(state.audioBook, state.audioTrackIndex, curSecs);
    const chName = activeCh ? activeCh.title : `Track ${state.audioTrackIndex + 1}`;
    const label = `${chName} · ${formatDurationClock(curSecs)}`;

    try {
      const res = await fetch(
        `/api/books/${encodeURIComponent(state.audioBook.summary.id)}/bookmarks`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chapter_index: state.audioTrackIndex,
            scroll_fraction: trackFrac,
            label,
            note: null,
          }),
        }
      );
      if (!res.ok) throw new Error("Could not save audio bookmark");
      const bm = await res.json();
      state.audioBook.summary.bookmarks.push(bm);
      if (state.currentBook && state.currentBook.summary.id === state.audioBook.summary.id) {
        state.currentBook.summary.bookmarks = state.audioBook.summary.bookmarks;
      }
      renderBookmarksPanel();
      showToast(`Bookmarked ${formatDurationClock(curSecs)}`);
    } catch (err) {
      showToast(err.message || "Failed to bookmark", "error");
    }
  }

  function updateAudioPlayerUI() {
    if (!state.audioBook) return;
    const { summary, content } = state.audioBook;
    const tracks = content.audio_tracks || [];
    const curSecs = Number(el.audioEl.currentTime) || 0;
    const { trackDur, clampedSecs, trackFrac, percent } = computeAudioProgressMetrics(
      state.audioBook,
      state.audioTrackIndex,
      curSecs
    );
    const activeCh = getAudioActiveChapter(state.audioBook, state.audioTrackIndex, curSecs);
    const isPlaying = !el.audioEl.paused && !el.audioEl.ended;
    state.audioPlaying = isPlaying;

    const isFullAudioOpen =
      state.currentBook && state.currentBook.summary.id === summary.id && content.format === "audio";

    if (isFullAudioOpen) {
      el.readerBookTitle.textContent = summary.title || content.title;
      el.readerChapterSubtitle.textContent = activeCh
        ? `${activeCh.title} · ${formatDurationClock(clampedSecs)}`
        : `TRACK ${state.audioTrackIndex + 1} OF ${Math.max(1, tracks.length)}`;
      el.readerProgressFill.style.width = `${percent}%`;

      el.audioPlayerTitle.textContent = summary.title || content.title;
      el.audioPlayerAuthor.textContent = summary.author || content.author;
      el.audioCoverTitle.textContent = summary.title || content.title;
      el.audioCoverAuthor.textContent = summary.author || content.author;
      el.audioPlayerChapter.textContent = activeCh
        ? `${activeCh.title.toUpperCase()} (${activeCh.index + 1}/${Math.max(1, (content.audio_chapters || []).length)})`
        : `TRACK ${state.audioTrackIndex + 1} OF ${Math.max(1, tracks.length)}`;

      if (!state.audioScrubbing) {
        el.audioScrubber.value = String(Math.round(trackFrac * 1000));
      }
      el.audioTimeElapsed.textContent = formatDurationClock(clampedSecs);
      el.audioTimeRemaining.textContent =
        trackDur > 0 ? `-${formatDurationClock(Math.max(0, trackDur - clampedSecs))}` : "--:--";
      el.audioOverallMeta.textContent = `${percent}% COMPLETE`;

      if (el.audioPlayIcon) {
        el.audioPlayIcon.innerHTML = isPlaying
          ? `<rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>`
          : `<polygon points="7 4 20 12 7 20 7 4" />`;
      }
      const speed = Number(state.prefs.audioSpeed) || 1.0;
      el.audioSpeedBtn.textContent = `${speed % 1 === 0 ? speed.toFixed(1) : speed}×`;
      el.audioSpeedBtn.classList.toggle("active", Math.abs(speed - 1.0) > 0.01);
      updateAudioSleepButton();
    }

    syncAudioMiniPlayer(percent, clampedSecs, isPlaying);
  }

  function syncAudioMiniPlayer(optPercent, optSecs, optPlaying) {
    if (!el.audioMiniPlayer) return;
    const showMini = Boolean(state.audioBook && !state.currentBook);
    el.audioMiniPlayer.classList.toggle("hidden", !showMini);
    el.libraryView.classList.toggle("has-mini-audio", showMini);
    if (!showMini || !state.audioBook) return;

    const { summary } = state.audioBook;
    const curSecs = typeof optSecs === "number" ? optSecs : Number(el.audioEl.currentTime) || 0;
    const metrics =
      typeof optPercent === "number"
        ? { percent: optPercent }
        : computeAudioProgressMetrics(state.audioBook, state.audioTrackIndex, curSecs);
    const isPlaying = typeof optPlaying === "boolean" ? optPlaying : !el.audioEl.paused;

    el.miniAudioTitle.textContent = summary.title;
    el.miniAudioSub.textContent = `${formatDurationClock(curSecs)} · ${metrics.percent}%`;
    el.miniAudioPlay.textContent = isPlaying ? "❚❚" : "▶";
    el.miniAudioProgressFill.style.width = `${metrics.percent}%`;

    if (el.miniAudioCover.dataset.bookId !== summary.id) {
      el.miniAudioCover.dataset.bookId = summary.id;
      el.miniAudioCover.setAttribute("data-cover", summary.cover_theme);
      attachPdfCoverThumb(el.miniAudioCover, summary);
    }
  }

  function syncAudioMediaSession() {
    if (!("mediaSession" in navigator) || !state.audioBook) return;
    try {
      const { summary } = state.audioBook;
      const artwork = summary.cover_image
        ? [{ src: `/api/books/${encodeURIComponent(summary.id)}/cover`, sizes: "512x512", type: "image/jpeg" }]
        : [];
      navigator.mediaSession.metadata = new MediaMetadata({
        title: summary.title,
        artist: summary.author,
        album: "Vellum Audiobooks",
        artwork,
      });
      navigator.mediaSession.setActionHandler("play", () => el.audioEl.play().catch(() => {}));
      navigator.mediaSession.setActionHandler("pause", () => el.audioEl.pause());
      navigator.mediaSession.setActionHandler("seekbackward", () => skipAudioSeconds(-15));
      navigator.mediaSession.setActionHandler("seekforward", () => skipAudioSeconds(30));
      navigator.mediaSession.setActionHandler("previoustrack", () => stepAudioChapter(-1));
      navigator.mediaSession.setActionHandler("nexttrack", () => stepAudioChapter(1));
      navigator.mediaSession.setActionHandler("seekto", (d) => {
        if (typeof d.seekTime === "number") {
          el.audioEl.currentTime = Math.max(0, d.seekTime);
          updateAudioPlayerUI();
        }
      });
    } catch (_) {}
  }

  function stopAndCloseAudioSession(saveFirst = true) {
    if (saveFirst && state.audioBook) {
      saveAudioProgressNow(true);
    }
    clearAudioSleepTimer();
    el.audioEl.pause();
    el.audioEl.removeAttribute("src");
    delete el.audioEl.dataset.trackUrl;
    el.audioEl.load();
    state.audioBook = null;
    state.audioPlaying = false;
    state.audioTrackIndex = 0;
    syncAudioMiniPlayer();
  }

  async function switchToLibraryView() {
    state.isRestoringPosition = false;
    stopTts();
    await saveProgressNow(true);
    toggleDrawer(false);
    resetNativePdfViewer();
    syncPdfPopoverMode(false);
    state.immersiveReader = false;
    el.readerView.classList.remove("immersive", "audio-active");
    closeImageLightbox();
    el.readerView.classList.remove("active");
    el.libraryView.classList.add("active");
    el.typographyPopover.classList.add("hidden");
    el.typographyBtn.classList.remove("active");
    el.originalPdfFrame.src = "about:blank";
    state.currentBook = null;
    state.reflowChapterSections = [];
    state.lastFooterUiKey = "";
    syncAudioMiniPlayer();
    syncAndroidReaderState();
    fetchLibrary();
    scheduleDriveAutoSync(2000);
  }

  function renderReader() {
    if (!state.currentBook) return;
    const { summary, content } = state.currentBook;
    state.lastFooterUiKey = "";
    el.readerBookTitle.textContent = summary.title || content.title;
    updateBookmarkButtonState();

    const isAudio = content.format === "audio";
    const isOriginalPdf = content.format === "pdf" && state.pdfViewMode === "original";

    el.readerView.classList.toggle("audio-active", isAudio);
    el.toggleSearchBtn.classList.toggle("hidden", isAudio);
    el.typographyBtn.classList.toggle("hidden", isAudio);
    if (el.toggleTtsBtn) {
      const canTts = !isAudio && !(content.format === "pdf" && !content.has_extracted_text);
      el.toggleTtsBtn.classList.toggle("hidden", !canTts);
    }

    el.pdfModeToggle.querySelectorAll(".seg-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-pdf-mode") === state.pdfViewMode);
    });

    syncPdfPopoverMode(isOriginalPdf);
    el.readerScrollArea.classList.toggle("hidden", isOriginalPdf || isAudio);
    el.originalPdfContainer.classList.toggle("hidden", !isOriginalPdf);
    el.audioPlayerContainer.classList.toggle("hidden", !isAudio);
    if (el.chapterProgressRow) {
      el.chapterProgressRow.classList.toggle("hidden", isOriginalPdf || isAudio);
    }

    renderTocPanel();
    renderBookmarksPanel();

    if (isAudio) {
      el.audioCoverArt.setAttribute("data-cover", summary.cover_theme);
      el.audioCoverArt.classList.remove("has-cover-img");
      const oldThumb = el.audioCoverArt.querySelector(".cover-thumb-img");
      if (oldThumb) oldThumb.remove();
      attachPdfCoverThumb(el.audioCoverArt, summary);
      updateAudioPlayerUI();
      return;
    }

    if (isOriginalPdf) {
      if (hasNativeAndroidPdf()) {
        renderNativePdf(content);
      } else {
        el.nativePdfBar.classList.add("hidden");
        el.nativePdfScroll.classList.add("hidden");
        el.originalPdfFrame.classList.remove("hidden");
        const targetUrl = `/api/books/${encodeURIComponent(content.id)}/file`;
        if (!el.originalPdfFrame.src.endsWith(targetUrl)) {
          el.originalPdfFrame.src = targetUrl;
        }
        el.readerChapterSubtitle.textContent = `${content.page_count || content.chapters.length} pages · Original PDF`;
        el.footerLocation.textContent = "Original PDF";
        el.footerPercent.textContent = "";
      }
      return;
    }

    renderReaderContent();
  }

  function renderReaderContent() {
    const { content } = state.currentBook;
    const chapters = content.chapters || [];
    const total = chapters.length;
    const isContinuous = state.prefs.flowMode === "continuous";

    el.readerArticle.innerHTML = "";

    if (!content.has_extracted_text && content.format === "pdf") {
      const notice = document.createElement("div");
      notice.className = "notice-box";
      notice.innerHTML = `
        <h3>Scanned or image-based PDF detected</h3>
        <p>This PDF does not contain an embedded text layer. You can view every page cleanly using Original PDF view.</p>
        <button id="switch-original-btn" class="cta-pill-btn compact-cta" type="button">OPEN ORIGINAL PDF</button>
      `;
      notice.querySelector("#switch-original-btn").addEventListener("click", () => {
        state.pdfViewMode = "original";
        renderReader();
      });
      el.readerArticle.appendChild(notice);
    }

    const toRender = isContinuous
      ? chapters
      : chapters[state.currentChapterIndex]
      ? [chapters[state.currentChapterIndex]]
      : [];

    const frag = document.createDocumentFragment();
    const sections = [];

    for (let sIdx = 0; sIdx < toRender.length; sIdx++) {
      const ch = toRender[sIdx];
      const section = document.createElement("section");
      section.className =
        isContinuous && sIdx >= 1 ? "chapter-section cv-chapter-deferred" : "chapter-section";
      section.id = ch.id;
      section.dataset.chapterIndex = String(ch.index);

      if (ch.page_number) {
        const badge = document.createElement("div");
        badge.className = "chapter-badge";
        badge.textContent = `Page ${ch.page_number}`;
        section.appendChild(badge);
      }

      if (ch.blocks.length === 0 && content.has_extracted_text) {
        const p = document.createElement("p");
        p.style.color = "var(--text-muted)";
        p.style.fontStyle = "italic";
        p.textContent = "(No text on this page)";
        section.appendChild(p);
      } else {
        for (let bIdx = 0; bIdx < ch.blocks.length; bIdx++) {
          const elNode = renderBlock(ch.blocks[bIdx]);
          elNode.dataset.ttsBlock = String(bIdx);
          section.appendChild(elNode);
        }
      }

      sections.push(section);
      frag.appendChild(section);
    }

    el.readerArticle.appendChild(frag);
    state.reflowChapterSections = sections;

    const currentCh = chapters[state.currentChapterIndex];
    if (currentCh) {
      el.readerChapterSubtitle.textContent = currentCh.page_number
        ? `PAGE ${currentCh.page_number} OF ${total}`
        : `${currentCh.title} · ${currentCh.index + 1}/${total}`;
    }

    el.readerPager.classList.toggle("hidden", isContinuous || total <= 1);
    el.prevChapterBtn.disabled = state.currentChapterIndex <= 0;
    el.nextChapterBtn.disabled = state.currentChapterIndex >= total - 1;
    el.pagerIndicator.textContent = `${state.currentChapterIndex + 1} / ${total}`;

    updateFooterAndBar(computeOverallPercent(computeCurrentScrollFraction()));
    updateActiveTocHighlight();
    if (state.ttsActive) {
      highlightActiveTtsDomBlock(false);
    }
  }

  function renderBlock(block) {
    switch (block.type) {
      case "heading": {
        const tag = `h${Math.min(Math.max(block.level || 2, 1), 4)}`;
        const h = document.createElement(tag);
        h.id = block.id;
        h.appendChild(renderHighlightedText(block.text));
        return h;
      }
      case "paragraph": {
        const p = document.createElement("p");
        renderSpansInto(p, block.spans);
        return p;
      }
      case "blockquote": {
        const bq = document.createElement("blockquote");
        renderSpansInto(bq, block.spans);
        return bq;
      }
      case "list": {
        const list = document.createElement(block.ordered ? "ol" : "ul");
        for (const itemSpans of block.items) {
          const li = document.createElement("li");
          renderSpansInto(li, itemSpans);
          list.appendChild(li);
        }
        return list;
      }
      case "table": {
        const wrap = document.createElement("div");
        wrap.className = "table-wrap";
        const table = document.createElement("table");
        block.rows.forEach((row, rIdx) => {
          const tr = document.createElement("tr");
          row.forEach((cell) => {
            const cellEl = document.createElement(rIdx === 0 ? "th" : "td");
            cellEl.appendChild(renderHighlightedText(cell));
            tr.appendChild(cellEl);
          });
          table.appendChild(tr);
        });
        wrap.appendChild(table);
        return wrap;
      }
      case "image": {
        const fig = document.createElement("figure");
        fig.className = "reader-figure";
        const bookId = state.currentBook?.summary?.id || state.currentBook?.content?.id || "";
        const srcUrl = `/api/books/${encodeURIComponent(bookId)}/asset?path=${encodeURIComponent(block.src || "")}`;
        const img = document.createElement("img");
        img.className = "reader-img";
        img.src = srcUrl;
        img.alt = block.alt || "";
        img.loading = "lazy";
        img.decoding = "async";
        img.addEventListener(
          "error",
          () => {
            fig.remove();
          },
          { once: true }
        );
        const captionText = (block.caption || "").trim();
        const lightboxCaption = captionText || (block.alt || "").trim();
        img.addEventListener("click", (e) => {
          e.stopPropagation();
          openImageLightbox(srcUrl, lightboxCaption);
        });
        fig.appendChild(img);
        if (captionText) {
          const cap = document.createElement("figcaption");
          cap.className = "reader-figcaption";
          cap.appendChild(renderHighlightedText(captionText));
          fig.appendChild(cap);
        }
        return fig;
      }
      case "divider":
        return document.createElement("hr");
      default:
        return document.createElement("div");
    }
  }

  function openImageLightbox(srcUrl, captionText = "") {
    if (!el.imageLightbox || !el.imageLightboxImg) return;
    el.imageLightboxImg.src = srcUrl;
    el.imageLightboxImg.alt = captionText || "Illustration";
    if (el.imageLightboxCaption) {
      el.imageLightboxCaption.textContent = captionText;
      el.imageLightboxCaption.classList.toggle("hidden", !captionText);
    }
    el.imageLightbox.classList.remove("hidden");
  }

  function closeImageLightbox() {
    if (!el.imageLightbox) return;
    el.imageLightbox.classList.add("hidden");
    if (el.imageLightboxImg) {
      el.imageLightboxImg.removeAttribute("src");
    }
  }

  function renderSpansInto(parent, spans) {
    for (const span of spans || []) {
      let node = renderHighlightedText(span.text);
      if (span.code) {
        const code = document.createElement("code");
        code.appendChild(node);
        node = code;
      }
      if (span.bold) {
        const strong = document.createElement("strong");
        strong.appendChild(node);
        node = strong;
      }
      if (span.italic) {
        const em = document.createElement("em");
        em.appendChild(node);
        node = em;
      }
      if (span.underline) {
        const u = document.createElement("u");
        u.appendChild(node);
        node = u;
      }
      if (span.strike) {
        const s = document.createElement("s");
        s.appendChild(node);
        node = s;
      }
      parent.appendChild(node);
    }
  }

  function renderHighlightedText(text) {
    const q = state.activeSearchQuery.trim();
    if (!q) return document.createTextNode(text);
    const lowerText = text.toLowerCase();
    const lowerQ = q.toLowerCase();
    if (!lowerText.includes(lowerQ)) return document.createTextNode(text);

    const frag = document.createDocumentFragment();
    let idx = 0;
    while (idx < text.length) {
      const match = lowerText.indexOf(lowerQ, idx);
      if (match === -1) {
        frag.appendChild(document.createTextNode(text.slice(idx)));
        break;
      }
      if (match > idx) {
        frag.appendChild(document.createTextNode(text.slice(idx, match)));
      }
      const mark = document.createElement("mark");
      mark.textContent = text.slice(match, match + q.length);
      frag.appendChild(mark);
      idx = match + q.length;
    }
    return frag;
  }

  function renderTocPanel() {
    if (!state.currentBook) return;
    const { format, toc, audio_chapters } = state.currentBook.content;
    el.drawerTocPanel.innerHTML = "";

    if (format === "audio") {
      const chapters = audio_chapters || [];
      if (chapters.length === 0) {
        el.drawerTocPanel.innerHTML = `<div class="drawer-empty">No chapters detected for this audiobook.</div>`;
        return;
      }
      for (const ch of chapters) {
        const btn = document.createElement("button");
        btn.className = "toc-item";
        btn.dataset.chapterIndex = String(ch.track_index);
        btn.dataset.audioChapterIdx = String(ch.index);
        btn.dataset.level = "1";
        const durLabel = ch.duration_secs > 0 ? formatDurationClock(ch.duration_secs) : "";
        btn.innerHTML = `
          <span>${escapeHtml(ch.title)}</span>
          ${durLabel ? `<span class="toc-page">${durLabel}</span>` : ""}
        `;
        btn.addEventListener("click", () => {
          jumpToAudioChapter(ch);
          if (window.innerWidth <= 900) toggleDrawer(false);
        });
        el.drawerTocPanel.appendChild(btn);
      }
      updateActiveTocHighlight();
      return;
    }

    if (!toc || toc.length === 0) {
      el.drawerTocPanel.innerHTML = `<div class="drawer-empty">No table of contents entries were detected in this document.</div>`;
      return;
    }

    for (const entry of toc) {
      const btn = document.createElement("button");
      btn.className = "toc-item";
      btn.dataset.chapterIndex = String(entry.chapter_index);
      btn.dataset.level = String(entry.level);
      btn.innerHTML = `
        <span>${escapeHtml(entry.title)}</span>
        ${entry.page_number ? `<span class="toc-page">p.${entry.page_number}</span>` : ""}
      `;
      btn.addEventListener("click", () => {
        jumpToChapter(entry.chapter_index, entry.id);
        if (window.innerWidth <= 900) toggleDrawer(false);
      });
      el.drawerTocPanel.appendChild(btn);
    }
    updateActiveTocHighlight();
  }

  function updateActiveTocHighlight() {
    el.drawerTocPanel.querySelectorAll(".toc-item").forEach((item) => {
      item.classList.toggle(
        "active",
        Number(item.dataset.chapterIndex) === state.currentChapterIndex
      );
    });
  }

  function renderBookmarksPanel() {
    if (!state.currentBook) return;
    const bookmarks = state.currentBook.summary.bookmarks || [];
    el.drawerBookmarksPanel.innerHTML = "";

    if (bookmarks.length === 0) {
      el.drawerBookmarksPanel.innerHTML = `
        <div class="drawer-empty">
          No bookmarks yet.<br />Tap the bookmark icon in the top bar while reading.
        </div>
      `;
      return;
    }

    const frag = document.createDocumentFragment();
    for (const bm of bookmarks) {
      const card = document.createElement("div");
      card.className = "bookmark-card";
      const pct = Math.round((bm.scroll_fraction || 0) * 100);
      const noteHtml = bm.note
        ? `<div class="bookmark-note-preview">${escapeHtml(bm.note)}</div>`
        : "";
      card.innerHTML = `
        <button class="bookmark-jump" type="button">
          <strong>${escapeHtml(bm.label)}</strong>
          <span>SECTION ${bm.chapter_index + 1} · ${pct}%</span>
          ${noteHtml}
        </button>
        <div class="bookmark-actions">
          <button class="icon-btn bm-edit-btn" type="button" title="Add or edit note" aria-label="Edit bookmark note">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <path d="M12 20h9" />
              <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
            </svg>
          </button>
          <button class="icon-btn bm-del-btn" type="button" title="Delete bookmark" aria-label="Delete bookmark">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
        </div>
      `;
      card.querySelector(".bookmark-jump").addEventListener("click", () => {
        if (state.currentBook?.content?.format === "audio") {
          const trackDur = getAudioDurationForTrack(state.audioBook, bm.chapter_index);
          const seekSecs = trackDur > 0 ? (bm.scroll_fraction || 0) * trackDur : 0;
          loadAudioTrack(bm.chapter_index, true, seekSecs);
        } else {
          jumpToChapter(bm.chapter_index, null, bm.scroll_fraction);
        }
        if (window.innerWidth <= 900) toggleDrawer(false);
      });
      card.querySelector(".bm-edit-btn").addEventListener("click", () => {
        openBookmarkNoteModal(bm);
      });
      card.querySelector(".bm-del-btn").addEventListener("click", () => {
        removeBookmark(bm.id);
      });
      frag.appendChild(card);
    }
    el.drawerBookmarksPanel.appendChild(frag);
  }

  function openBookmarkNoteModal(bm) {
    if (!bm || !el.bookmarkNoteModal) return;
    state.editingBookmarkId = bm.id;
    const pct = Math.round((bm.scroll_fraction || 0) * 100);
    if (el.bookmarkNoteSub) {
      el.bookmarkNoteSub.textContent = `SECTION ${bm.chapter_index + 1} · ${pct}%`;
    }
    if (el.bookmarkLabelInput) {
      el.bookmarkLabelInput.value = bm.label || "";
    }
    if (el.bookmarkNoteInput) {
      el.bookmarkNoteInput.value = bm.note || "";
    }
    el.bookmarkNoteModal.classList.remove("hidden");
    requestAnimationFrame(() => {
      if (el.bookmarkNoteInput) el.bookmarkNoteInput.focus();
    });
  }

  async function saveBookmarkNoteApi(bookmarkId, label, note) {
    if (!state.currentBook) return;
    const bookId = state.currentBook.summary.id;
    const res = await fetch(
      `/api/books/${encodeURIComponent(bookId)}/bookmarks/${encodeURIComponent(bookmarkId)}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          label: label || null,
          note: note || null,
        }),
      }
    );
    const payload = await res.json();
    if (!res.ok) throw new Error(payload.error || "Could not update bookmark");
    const list = state.currentBook.summary.bookmarks || [];
    const idx = list.findIndex((b) => b.id === bookmarkId);
    if (idx >= 0) list[idx] = payload;
    if (state.audioBook && state.audioBook.summary.id === bookId) {
      state.audioBook.summary.bookmarks = state.currentBook.summary.bookmarks;
    }
    renderBookmarksPanel();
    showToast("Saved bookmark note");
  }

  /* ========================================================================
     Offline Read-Aloud (TTS) Engine
     ======================================================================== */

  const TTS_SPEEDS = [0.75, 1.0, 1.25, 1.5, 1.75, 2.0];
  let ttsInternalNav = false;

  function hasNativeAndroidTts() {
    try {
      return Boolean(
        window.VellumAndroid &&
          typeof window.VellumAndroid.hasNativeTts === "function" &&
          window.VellumAndroid.hasNativeTts()
      );
    } catch (_) {
      return false;
    }
  }

  function hasWebSpeechTts() {
    return (
      typeof window.speechSynthesis !== "undefined" &&
      typeof window.SpeechSynthesisUtterance !== "undefined"
    );
  }

  function splitTtsChunks(rawText, maxLen = 3000) {
    const cleaned = String(rawText || "").replace(/\s+/g, " ").trim();
    if (!cleaned) return [];
    if (cleaned.length <= maxLen) return [cleaned];
    const chunks = [];
    let rest = cleaned;
    while (rest.length > maxLen) {
      let cut = rest.lastIndexOf(". ", maxLen);
      if (cut < maxLen * 0.4) cut = rest.lastIndexOf(" ", maxLen);
      if (cut < 1) cut = maxLen;
      else cut += 1;
      const piece = rest.slice(0, cut).trim();
      if (piece) chunks.push(piece);
      rest = rest.slice(cut).trim();
    }
    if (rest) chunks.push(rest);
    return chunks;
  }

  function collectChapterTtsBlocks(chapterIdx) {
    if (!state.currentBook || !state.currentBook.content) return [];
    const chapters = state.currentBook.content.chapters || [];
    const ch = chapters[chapterIdx];
    if (!ch || !Array.isArray(ch.blocks)) return [];
    const items = [];
    ch.blocks.forEach((block, bIdx) => {
      if (
        block.type !== "heading" &&
        block.type !== "paragraph" &&
        block.type !== "blockquote" &&
        block.type !== "list"
      ) {
        return;
      }
      const chunks = splitTtsChunks(blockPlainText(block));
      for (const chunk of chunks) {
        items.push({ text: chunk, domIndex: bIdx });
      }
    });
    return items;
  }

  function clearTtsHighlight() {
    el.readerArticle.querySelectorAll(".tts-speaking").forEach((node) => {
      node.classList.remove("tts-speaking");
    });
  }

  function highlightActiveTtsDomBlock(autoScroll = true) {
    clearTtsHighlight();
    if (!state.ttsActive || state.pdfViewMode === "original") return;
    const item = state.ttsBlocks[state.ttsBlockIndex];
    if (!item) return;
    const sec = el.readerArticle.querySelector(
      `section.chapter-section[data-chapter-index="${state.currentChapterIndex}"]`
    );
    if (!sec) return;
    const node = sec.querySelector(`[data-tts-block="${item.domIndex}"]`);
    if (!node) return;
    node.classList.add("tts-speaking");
    if (autoScroll) {
      const areaRect = el.readerScrollArea.getBoundingClientRect();
      const nodeRect = node.getBoundingClientRect();
      if (nodeRect.top < areaRect.top + 56 || nodeRect.bottom > areaRect.bottom - 72) {
        node.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    }
  }

  function updateTtsUi() {
    if (!el.ttsBar || !el.toggleTtsBtn) return;
    el.ttsBar.classList.toggle("hidden", !state.ttsActive);
    el.toggleTtsBtn.classList.toggle("active", state.ttsActive);
    if (!state.ttsActive) return;

    const total = state.ttsBlocks.length;
    const idx = Math.min(total, state.ttsBlockIndex + 1);
    const ch = state.currentBook?.content?.chapters?.[state.currentChapterIndex];
    const chLabel = ch?.page_number
      ? `PAGE ${ch.page_number}`
      : `CH ${state.currentChapterIndex + 1}`;
    const statePrefix = state.ttsPaused ? "PAUSED" : "READING";
    if (el.ttsStatusText) {
      el.ttsStatusText.textContent =
        total > 0 ? `${statePrefix} · ${chLabel} (${idx}/${total})` : `${statePrefix} · ${chLabel}`;
    }
    if (el.ttsPlayBtn) {
      el.ttsPlayBtn.textContent = state.ttsPaused ? "▶" : "❚❚";
      el.ttsPlayBtn.title = state.ttsPaused ? "Resume read aloud" : "Pause read aloud";
    }
    if (el.ttsSpeedBtn) {
      const spd = Number(state.prefs.ttsSpeed) || 1.0;
      el.ttsSpeedBtn.textContent = `${spd % 1 === 0 ? spd.toFixed(1) : spd}×`;
    }
  }

  function haltTtsOutputOnly() {
    state.ttsCurrentUtteranceId = "";
    if (hasNativeAndroidTts()) {
      try {
        window.VellumAndroid.ttsStop();
      } catch (_) {}
    }
    if (hasWebSpeechTts()) {
      try {
        window.speechSynthesis.cancel();
      } catch (_) {}
    }
  }

  function stopTts() {
    if (!state.ttsActive && !state.ttsCurrentUtteranceId) return;
    haltTtsOutputOnly();
    state.ttsActive = false;
    state.ttsPaused = false;
    state.ttsBlocks = [];
    state.ttsBlockIndex = 0;
    clearTtsHighlight();
    updateTtsUi();
  }

  function findViewportTtsStartIndex(blocks) {
    if (!blocks.length || state.pdfViewMode === "original") return 0;
    const sec = el.readerArticle.querySelector(
      `section.chapter-section[data-chapter-index="${state.currentChapterIndex}"]`
    );
    if (!sec) return 0;
    const topEdge = el.readerScrollArea.getBoundingClientRect().top + 48;
    const nodes = sec.querySelectorAll("[data-tts-block]");
    for (const node of nodes) {
      const rect = node.getBoundingClientRect();
      if (rect.bottom > topEdge + 12) {
        const domIdx = Number(node.dataset.ttsBlock);
        const found = blocks.findIndex((b) => b.domIndex >= domIdx);
        if (found >= 0) return found;
        break;
      }
    }
    return 0;
  }

  function speakCurrentTtsBlock() {
    if (!state.ttsActive || state.ttsPaused || !state.currentBook) return;
    const item = state.ttsBlocks[state.ttsBlockIndex];
    if (!item) {
      advanceTtsChapterOrFinish();
      return;
    }

    if (el.audioEl && !el.audioEl.paused) {
      el.audioEl.pause();
    }

    const uttId = `vtts_${++state.ttsUtteranceSeq}`;
    state.ttsCurrentUtteranceId = uttId;
    const rate = Number(state.prefs.ttsSpeed) || 1.0;

    highlightActiveTtsDomBlock(true);
    updateTtsUi();

    if (hasNativeAndroidTts()) {
      try {
        window.VellumAndroid.ttsSpeak(item.text, rate, uttId);
        return;
      } catch (_) {}
    }

    if (hasWebSpeechTts()) {
      try {
        window.speechSynthesis.cancel();
        const utt = new SpeechSynthesisUtterance(item.text);
        utt.rate = rate;
        utt.onend = () => {
          if (window.vellumOnTtsEvent) window.vellumOnTtsEvent("done", uttId);
        };
        utt.onerror = () => {
          if (window.vellumOnTtsEvent) window.vellumOnTtsEvent("error", uttId);
        };
        window.speechSynthesis.speak(utt);
        return;
      } catch (_) {}
    }

    stopTts();
    showToast("Text-to-Speech is not available on this device", "error");
  }

  function advanceTtsChapterOrFinish() {
    if (!state.currentBook || !state.ttsActive) return;
    const chapters = state.currentBook.content.chapters || [];
    let nextCh = state.currentChapterIndex + 1;
    let nextBlocks = [];
    while (nextCh < chapters.length) {
      nextBlocks = collectChapterTtsBlocks(nextCh);
      if (nextBlocks.length > 0) break;
      nextCh += 1;
    }

    if (nextCh >= chapters.length || nextBlocks.length === 0) {
      stopTts();
      showToast("Finished reading aloud", "success");
      return;
    }

    ttsInternalNav = true;
    try {
      if (state.pdfViewMode === "original" && hasNativeAndroidPdf() && state.pdfFrames.length > 0) {
        scrollToPdfPage(nextCh, 0, true);
        scheduleProgressSave();
      } else {
        jumpToChapter(nextCh, null, 0);
      }
    } finally {
      ttsInternalNav = false;
    }

    state.ttsBlocks = nextBlocks;
    state.ttsBlockIndex = 0;
    speakCurrentTtsBlock();
  }

  function startOrToggleTts() {
    if (!state.currentBook || state.currentBook.content.format === "audio") return;
    if (state.ttsActive) {
      stopTts();
      return;
    }
    if (!hasNativeAndroidTts() && !hasWebSpeechTts()) {
      showToast("Text-to-Speech engine not available on this device", "error");
      return;
    }
    const { content } = state.currentBook;
    if (content.format === "pdf" && !content.has_extracted_text) {
      showToast("This scanned PDF has no embedded text layer for Read Aloud", "info");
      return;
    }

    const initialChIdx = state.currentChapterIndex;
    let chIdx = initialChIdx;
    let blocks = collectChapterTtsBlocks(chIdx);
    const chapters = content.chapters || [];
    while (blocks.length === 0 && chIdx + 1 < chapters.length) {
      chIdx += 1;
      blocks = collectChapterTtsBlocks(chIdx);
    }
    if (blocks.length === 0) {
      showToast("No readable text found in this section", "info");
      return;
    }

    const sameChapter = chIdx === initialChIdx;
    const startIdx = sameChapter ? findViewportTtsStartIndex(blocks) : 0;

    if (!sameChapter) {
      ttsInternalNav = true;
      try {
        if (state.pdfViewMode === "original" && hasNativeAndroidPdf() && state.pdfFrames.length > 0) {
          scrollToPdfPage(chIdx, 0, true);
        } else {
          jumpToChapter(chIdx, null, 0);
        }
      } finally {
        ttsInternalNav = false;
      }
    }

    state.ttsActive = true;
    state.ttsPaused = false;
    state.ttsBlocks = blocks;
    state.ttsBlockIndex = startIdx;
    triggerHaptic();
    speakCurrentTtsBlock();
  }

  function pauseOrResumeTts() {
    if (!state.ttsActive) return;
    if (state.ttsPaused) {
      state.ttsPaused = false;
      speakCurrentTtsBlock();
    } else {
      state.ttsPaused = true;
      haltTtsOutputOnly();
      updateTtsUi();
    }
  }

  function stepTtsBlock(delta) {
    if (!state.ttsActive || !state.currentBook) return;
    const nextIdx = state.ttsBlockIndex + delta;
    if (nextIdx >= 0 && nextIdx < state.ttsBlocks.length) {
      state.ttsBlockIndex = nextIdx;
      state.ttsPaused = false;
      haltTtsOutputOnly();
      speakCurrentTtsBlock();
      return;
    }
    if (nextIdx >= state.ttsBlocks.length) {
      state.ttsPaused = false;
      haltTtsOutputOnly();
      advanceTtsChapterOrFinish();
      return;
    }
    if (nextIdx < 0 && state.currentChapterIndex > 0) {
      let prevCh = state.currentChapterIndex - 1;
      let prevBlocks = [];
      while (prevCh >= 0) {
        prevBlocks = collectChapterTtsBlocks(prevCh);
        if (prevBlocks.length > 0) break;
        prevCh -= 1;
      }
      if (prevCh >= 0 && prevBlocks.length > 0) {
        haltTtsOutputOnly();
        ttsInternalNav = true;
        try {
          if (state.pdfViewMode === "original" && hasNativeAndroidPdf() && state.pdfFrames.length > 0) {
            scrollToPdfPage(prevCh, 0, true);
          } else {
            jumpToChapter(prevCh, null, 0);
          }
        } finally {
          ttsInternalNav = false;
        }
        state.ttsBlocks = prevBlocks;
        state.ttsBlockIndex = Math.max(0, prevBlocks.length - 1);
        state.ttsPaused = false;
        speakCurrentTtsBlock();
      }
    }
  }

  function cycleTtsSpeed() {
    const cur = Number(state.prefs.ttsSpeed) || 1.0;
    const idx = TTS_SPEEDS.findIndex((s) => Math.abs(s - cur) < 0.01);
    const next = TTS_SPEEDS[(idx + 1) % TTS_SPEEDS.length];
    state.prefs.ttsSpeed = next;
    savePrefs();
    updateTtsUi();
    if (state.ttsActive && !state.ttsPaused) {
      haltTtsOutputOnly();
      speakCurrentTtsBlock();
    }
  }

  window.vellumOnTtsEvent = (event, utteranceId) => {
    if (!state.ttsActive || state.ttsPaused) return;
    if (!utteranceId || utteranceId !== state.ttsCurrentUtteranceId) return;
    if (event === "done") {
      if (state.ttsBlockIndex + 1 < state.ttsBlocks.length) {
        state.ttsBlockIndex += 1;
        speakCurrentTtsBlock();
      } else {
        advanceTtsChapterOrFinish();
      }
    } else if (event === "unavailable") {
      stopTts();
      showToast("Android Text-to-Speech voice engine is unavailable", "error");
    } else if (event === "error") {
      if (state.ttsBlockIndex + 1 < state.ttsBlocks.length) {
        state.ttsBlockIndex += 1;
        speakCurrentTtsBlock();
      } else {
        stopTts();
      }
    }
  };

  function jumpToChapter(chapterIndex, headingId = null, scrollFraction = 0) {
    if (!state.currentBook) return;
    const prevChIdx = state.currentChapterIndex;
    const isOrigNativePdf = state.pdfViewMode === "original" && hasNativeAndroidPdf();
    const total = isOrigNativePdf
      ? Math.max(1, state.pdfPageCount || state.currentBook.content.chapters.length)
      : Math.max(1, state.currentBook.content.chapters.length);
    const targetIdx = Math.max(0, Math.min(chapterIndex, total - 1));

    const maybeSyncTtsToManualChapter = () => {
      if (state.ttsActive && !ttsInternalNav && state.currentChapterIndex !== prevChIdx) {
        haltTtsOutputOnly();
        const nextBlocks = collectChapterTtsBlocks(state.currentChapterIndex);
        if (nextBlocks.length > 0) {
          state.ttsBlocks = nextBlocks;
          state.ttsBlockIndex = 0;
          if (!state.ttsPaused) {
            speakCurrentTtsBlock();
          } else {
            updateTtsUi();
          }
        } else {
          stopTts();
        }
      }
    };

    if (isOrigNativePdf && state.pdfFrames.length > 0) {
      scrollToPdfPage(targetIdx, scrollFraction, false);
      maybeSyncTtsToManualChapter();
      scheduleProgressSave();
      return;
    }

    state.currentChapterIndex = targetIdx;

    if (state.pdfViewMode === "original") {
      state.pdfViewMode = "reflow";
    }

    if (state.prefs.flowMode === "paginated") {
      renderReader();
      if (headingId) {
        const target = document.getElementById(headingId);
        if (target) {
          target.scrollIntoView({ behavior: "smooth", block: "start" });
        } else {
          el.readerScrollArea.scrollTop = 0;
        }
      } else {
        restoreScrollPosition(scrollFraction);
      }
    } else {
      renderReader();
      const target =
        (headingId && document.getElementById(headingId)) ||
        document.getElementById(`ch-${state.currentChapterIndex}`);
      if (target) {
        target.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    }
    maybeSyncTtsToManualChapter();
    scheduleProgressSave();
  }

  /* ========================================================================
     In-Book Search (Yielding Long-Task-Free Scanner)
     ======================================================================== */

  async function runInBookSearch(query) {
    const runId = ++state.searchRunId;
    state.activeSearchQuery = query;
    const q = query.trim().toLowerCase();

    if (!q || !state.currentBook) {
      el.bookSearchCount.textContent = "";
      el.bookSearchResults.classList.add("hidden");
      el.bookSearchResults.innerHTML = "";
      if (state.currentBook) renderReaderContent();
      return;
    }

    const matches = [];
    const chapters = state.currentBook.content.chapters || [];
    let deadline = performance.now() + 42;

    for (let cIdx = 0; cIdx < chapters.length; cIdx++) {
      const ch = chapters[cIdx];
      for (const block of ch.blocks) {
        const text = blockPlainText(block);
        const lower = text.toLowerCase();
        const pos = lower.indexOf(q);
        if (pos !== -1) {
          const start = Math.max(0, pos - 45);
          const end = Math.min(text.length, pos + q.length + 75);
          const prefix = start > 0 ? "..." : "";
          const suffix = end < text.length ? "..." : "";
          matches.push({
            chapterIndex: ch.index,
            chapterTitle: ch.page_number ? `Page ${ch.page_number}` : ch.title,
            snippet: `${prefix}${text.slice(start, end)}${suffix}`,
          });
        }
        if (matches.length >= 60) break;
      }
      if (matches.length >= 60) break;
      if (performance.now() >= deadline) {
        await yieldToMain();
        if (runId !== state.searchRunId || !state.currentBook) return;
        deadline = performance.now() + 42;
      }
    }

    if (runId !== state.searchRunId || !state.currentBook) return;

    el.bookSearchCount.textContent =
      matches.length === 1 ? "1 MATCH" : `${matches.length} MATCHES`;
    el.bookSearchResults.innerHTML = "";
    el.bookSearchResults.classList.remove("hidden");

    if (matches.length === 0) {
      el.bookSearchResults.innerHTML = `<div class="drawer-empty">No passages match "${escapeHtml(query)}".</div>`;
    } else {
      const frag = document.createDocumentFragment();
      for (const m of matches) {
        const item = document.createElement("button");
        item.className = "search-result-item";
        item.innerHTML = `
          <span class="search-result-ch">${escapeHtml(m.chapterTitle)}</span>
          <span class="search-result-snippet">${highlightSnippetHtml(m.snippet, query)}</span>
        `;
        item.addEventListener("click", () => {
          jumpToChapter(m.chapterIndex);
          el.bookSearchResults.classList.add("hidden");
        });
        frag.appendChild(item);
      }
      el.bookSearchResults.appendChild(frag);
    }

    renderReaderContent();
  }

  function blockPlainText(block) {
    if (block.type === "heading") return block.text || "";
    if (block.type === "paragraph" || block.type === "blockquote") {
      return (block.spans || []).map((s) => s.text).join("");
    }
    if (block.type === "list") {
      return (block.items || [])
        .map((item) => item.map((s) => s.text).join(""))
        .join(" ");
    }
    if (block.type === "table") {
      return (block.rows || []).flat().join(" ");
    }
    if (block.type === "image") {
      return block.caption || block.alt || "";
    }
    return "";
  }

  function highlightSnippetHtml(snippet, query) {
    const q = query.trim();
    if (!q) return escapeHtml(snippet);
    const lower = snippet.toLowerCase();
    const qLower = q.toLowerCase();
    let out = "";
    let idx = 0;
    while (idx < snippet.length) {
      const m = lower.indexOf(qLower, idx);
      if (m === -1) {
        out += escapeHtml(snippet.slice(idx));
        break;
      }
      out += escapeHtml(snippet.slice(idx, m));
      out += `<mark>${escapeHtml(snippet.slice(m, m + q.length))}</mark>`;
      idx = m + q.length;
    }
    return out;
  }

  /* ========================================================================
     Scroll & Progress Calculations
     ======================================================================== */

  function computeCurrentScrollFraction() {
    if (state.currentBook && state.pdfViewMode === "original" && hasNativeAndroidPdf() && state.pdfPageCount > 0) {
      if (state.prefs.pdfLayout === "paged") {
        return state.currentChapterIndex >= state.pdfPageCount - 1 ? 1 : 0;
      }
      const area = el.nativePdfScroll;
      const maxScroll = area.scrollHeight - area.clientHeight;
      if (maxScroll > 0 && area.scrollTop >= maxScroll - 8) {
        return 1;
      }
      const frame = state.pdfFrames[state.currentChapterIndex];
      if (!frame) return 0;
      const frameHeight = frame.getBoundingClientRect().height;
      if (frameHeight <= 0) return 0;
      const frameTopInScroll = getFrameScrollTop(frame);
      const inset = getPdfScrollTopInset();
      const offsetWithinPage = area.scrollTop - Math.max(0, frameTopInScroll - inset);
      return Math.min(1, Math.max(0, offsetWithinPage / frameHeight));
    }
    const area = el.readerScrollArea;
    const maxScroll = area.scrollHeight - area.clientHeight;
    if (maxScroll <= 0) return 0;
    return Math.min(1, Math.max(0, area.scrollTop / maxScroll));
  }

  function restoreScrollPosition(scrollFrac) {
    state.isRestoringPosition = true;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const area = el.readerScrollArea;
        const maxScroll = area.scrollHeight - area.clientHeight;
        area.scrollTop = maxScroll > 0 ? Math.min(1, Math.max(0, scrollFrac)) * maxScroll : 0;
        const pct = computeOverallPercent(computeCurrentScrollFraction());
        updateFooterAndBar(pct);
        setTimeout(() => {
          state.isRestoringPosition = false;
          state.pendingRestoreScrollFrac = 0;
        }, 200);
      });
    });
  }

  function syncContinuousActiveChapter() {
    if (!state.currentBook || state.prefs.flowMode !== "continuous" || state.pdfViewMode === "original") {
      return;
    }
    const sections = state.reflowChapterSections;
    if (!sections || sections.length <= 1) return;
    const containerTop = el.readerScrollArea.getBoundingClientRect().top + 80;
    let activeIdx = 0;
    for (let i = 0; i < sections.length; i++) {
      const sec = sections[i];
      const rect = sec.getBoundingClientRect();
      if (rect.top <= containerTop) {
        activeIdx = Number(sec.dataset.chapterIndex) || 0;
      } else {
        break;
      }
    }
    if (activeIdx !== state.currentChapterIndex) {
      state.currentChapterIndex = activeIdx;
      const ch = state.currentBook.content.chapters[activeIdx];
      const total = state.currentBook.content.chapters.length;
      if (ch) {
        el.readerChapterSubtitle.textContent = ch.page_number
          ? `PAGE ${ch.page_number} OF ${total}`
          : `${ch.title} · ${ch.index + 1}/${total}`;
      }
      updateActiveTocHighlight();
    }
  }

  function computeOverallPercent(scrollFrac) {
    if (!state.currentBook) return 0;
    if (state.pdfViewMode === "original" && state.pdfPageCount > 0) {
      if (state.prefs.pdfLayout === "paged") {
        if (state.currentChapterIndex >= state.pdfPageCount - 1) return 100;
        return Math.min(99, Math.max(1, Math.round(((state.currentChapterIndex + 1) / state.pdfPageCount) * 100)));
      }
      const area = el.nativePdfScroll;
      const maxScroll = area.scrollHeight - area.clientHeight;
      if (maxScroll > 0 && area.scrollTop >= maxScroll - 8) return 100;
      const raw = ((state.currentChapterIndex + Math.min(1, Math.max(0, scrollFrac))) / state.pdfPageCount) * 100;
      return Math.min(100, Math.max(1, Math.round(raw)));
    }
    const chapters = state.currentBook.content.chapters || [];
    const total = chapters.length;
    if (total === 0) return 0;
    if (state.prefs.flowMode === "continuous") {
      return Math.round(scrollFrac * 100);
    }
    const base = state.currentChapterIndex / total;
    const intra = scrollFrac / total;
    return Math.min(100, Math.round((base + intra) * 100));
  }

  function computeCurrentChapterFraction() {
    if (!state.currentBook) return 0;
    const isOrigPdf = state.currentBook.content.format === "pdf" && state.pdfViewMode === "original";
    if (isOrigPdf || state.currentBook.content.format === "audio") return 0;

    const area = el.readerScrollArea;
    if (!area) return 0;

    if (state.prefs.flowMode === "continuous") {
      const sections = state.reflowChapterSections || [];
      const activeSec =
        sections.find((s) => Number(s.dataset.chapterIndex) === state.currentChapterIndex) ||
        sections[0];
      if (!activeSec) {
        const maxScroll = area.scrollHeight - area.clientHeight;
        return maxScroll <= 16 ? 1 : Math.min(1, Math.max(0, area.scrollTop / maxScroll));
      }
      const areaRect = area.getBoundingClientRect();
      const secRect = activeSec.getBoundingClientRect();
      const scrollable = secRect.height - areaRect.height;
      if (scrollable <= 16) {
        return secRect.top <= areaRect.top + 80 ? 1 : 0;
      }
      return Math.min(1, Math.max(0, (areaRect.top - secRect.top) / scrollable));
    }

    const maxScroll = area.scrollHeight - area.clientHeight;
    if (maxScroll <= 16) return 1;
    return Math.min(1, Math.max(0, area.scrollTop / maxScroll));
  }

  function seekWithinCurrentChapter(frac) {
    if (!state.currentBook) return;
    const clamped = Math.min(1, Math.max(0, frac));
    const area = el.readerScrollArea;
    if (!area) return;

    if (state.prefs.flowMode === "continuous") {
      const sections = state.reflowChapterSections || [];
      const activeSec =
        sections.find((s) => Number(s.dataset.chapterIndex) === state.currentChapterIndex) ||
        sections[0];
      if (activeSec) {
        const areaRect = area.getBoundingClientRect();
        const secRect = activeSec.getBoundingClientRect();
        const secTopInScroll = area.scrollTop + (secRect.top - areaRect.top);
        const scrollable = Math.max(0, secRect.height - areaRect.height);
        area.scrollTop = Math.max(0, secTopInScroll + clamped * scrollable);
        updateFooterAndBar(computeOverallPercent(computeCurrentScrollFraction()));
        scheduleProgressSave();
        return;
      }
    }

    const maxScroll = Math.max(0, area.scrollHeight - area.clientHeight);
    area.scrollTop = clamped * maxScroll;
    updateFooterAndBar(computeOverallPercent(computeCurrentScrollFraction()));
    scheduleProgressSave();
  }

  function updateFooterAndBar(percent) {
    if (!state.currentBook) return;
    const isAudio = state.currentBook.content.format === "audio";
    const isOrigPdf = state.currentBook.content.format === "pdf" && state.pdfViewMode === "original";
    const showChapterBar = !isAudio && !isOrigPdf;
    const chapters = state.currentBook.content.chapters || [];
    const total = isOrigPdf ? Math.max(1, state.pdfPageCount || chapters.length) : Math.max(1, chapters.length);
    const chapterFrac = showChapterBar ? computeCurrentChapterFraction() : 0;
    const chapterPct = showChapterBar ? Math.round(chapterFrac * 100) : 0;

    const uiKey = `${state.currentChapterIndex}:${percent}:${chapterPct}:${total}:${state.scrubberDragging ? 1 : 0}:${showChapterBar ? 1 : 0}`;
    if (uiKey === state.lastFooterUiKey) return;
    state.lastFooterUiKey = uiKey;

    const ch = chapters[state.currentChapterIndex];
    const unit = isOrigPdf || (ch && ch.page_number) ? "PAGE" : "CH";
    const minsLeft = Math.max(
      1,
      Math.round((state.currentBook.summary.reading_minutes || 1) * (1 - percent / 100))
    );

    if (el.chapterProgressRow) {
      el.chapterProgressRow.classList.toggle("hidden", !showChapterBar);
      if (showChapterBar) {
        const chTitle = ch && ch.title ? ch.title : `Chapter ${state.currentChapterIndex + 1}`;
        if (el.chapterProgressLabel) {
          el.chapterProgressLabel.textContent = `CHAPTER · ${chTitle}`;
        }
        if (el.chapterProgressFill) {
          el.chapterProgressFill.style.width = `${chapterPct}%`;
        }
        if (el.chapterProgressTrack) {
          el.chapterProgressTrack.setAttribute("aria-valuenow", String(chapterPct));
        }
        if (el.chapterProgressPercent) {
          const chWords = ch?.word_count || 0;
          const chMinsTotal = chWords > 0 ? chWords / 220 : 0;
          const chMinsLeft =
            chMinsTotal > 0 ? Math.max(1, Math.round(chMinsTotal * (1 - chapterFrac))) : 0;
          el.chapterProgressPercent.textContent =
            chapterPct >= 99
              ? "100%"
              : chMinsLeft > 0
              ? `${chapterPct}% · ${chMinsLeft} MIN LEFT`
              : `${chapterPct}%`;
        }
      }
    }

    el.footerLocation.textContent = `${unit} ${state.currentChapterIndex + 1} OF ${total}`;
    const bookPrefix = showChapterBar ? "BOOK " : "";
    el.footerPercent.textContent =
      percent >= 99 ? `${bookPrefix}100% COMPLETE` : `${bookPrefix}${percent}% · ${minsLeft} MIN LEFT`;
    el.readerProgressFill.style.width = `${percent}%`;
    if (el.immersiveBadge) {
      el.immersiveBadge.textContent =
        showChapterBar && total > 1
          ? `CH ${state.currentChapterIndex + 1}/${total} (${chapterPct}%) · BOOK ${percent}%`
          : total > 1
          ? `${state.currentChapterIndex + 1} / ${total} · ${percent}%`
          : `${percent}%`;
    }
    updateBookmarkButtonState();

    // Sync ReadEra scrubber
    if (el.readerScrubber && !state.scrubberDragging) {
      if (total > 1) {
        el.readerScrubber.min = "0";
        el.readerScrubber.max = String(total - 1);
        el.readerScrubber.value = String(Math.min(total - 1, state.currentChapterIndex));
      } else {
        el.readerScrubber.min = "0";
        el.readerScrubber.max = "100";
        el.readerScrubber.value = String(Math.min(100, Math.max(0, percent)));
      }
    }
  }

  function toggleDrawer(force) {
    state.drawerOpen = typeof force === "boolean" ? force : !state.drawerOpen;
    el.readerDrawer.classList.toggle("hidden", !state.drawerOpen);
    if (el.drawerScrim) {
      el.drawerScrim.classList.toggle("hidden", !state.drawerOpen);
    }
    el.toggleDrawerBtn.classList.toggle("active", state.drawerOpen);
  }

  function switchDrawerTab(tab) {
    state.drawerTab = tab;
    el.drawerTocPanel.classList.toggle("hidden", tab !== "toc");
    el.drawerBookmarksPanel.classList.toggle("hidden", tab !== "bookmarks");
    el.readerDrawer.querySelectorAll("[data-drawer-tab]").forEach((btn) => {
      const active = btn.getAttribute("data-drawer-tab") === tab;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
  }

  /* ========================================================================
     Toasts & Helpers
     ======================================================================== */

  function showToast(message, type = "info") {
    const toast = document.createElement("div");
    toast.className = `toast ${type}`;
    toast.textContent = message;
    el.toastContainer.appendChild(toast);
    const duration = type === "error" ? 5500 : 3200;
    setTimeout(() => toast.remove(), duration);
  }

  function formatBytes(bytes) {
    if (!bytes) return "0 B";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function escapeAttr(str) {
    return escapeHtml(str).replace(/'/g, "&#39;");
  }

  /* ========================================================================
     Event Wiring
     ======================================================================== */

  function bindEvents() {
    // Bottom navigation tabs
    el.bottomNav.querySelectorAll(".bottom-nav-item").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.tab = btn.getAttribute("data-tab") || "library";
        state.drillShelf = null;
        state.filter = "all";
        renderView();
        window.scrollTo({ top: 0, behavior: "instant" });
      });
    });

    // Drill-down back button
    el.drilldownBackBtn.addEventListener("click", () => {
      state.drillShelf = null;
      state.filter = "all";
      renderView();
    });

    // Header actions
    el.headerSearchBtn.addEventListener("click", () => {
      state.searchOpen = !state.searchOpen;
      el.headerSearchBtn.classList.toggle("active", state.searchOpen);
      el.headerSearchWrap.classList.toggle("hidden", !state.searchOpen);
      if (state.searchOpen) {
        requestAnimationFrame(() => el.librarySearch.focus());
      } else if (state.searchQuery) {
        state.searchQuery = "";
        el.librarySearch.value = "";
        el.clearSearchBtn.classList.add("hidden");
        renderView();
      }
    });

    el.librarySearch.addEventListener("input", () => {
      state.searchQuery = el.librarySearch.value;
      el.clearSearchBtn.classList.toggle("hidden", !state.searchQuery);
      if (state.libSearchTimer) clearTimeout(state.libSearchTimer);
      state.libSearchTimer = setTimeout(() => {
        state.libSearchTimer = null;
        renderView();
      }, 90);
    });

    el.clearSearchBtn.addEventListener("click", () => {
      state.searchQuery = "";
      el.librarySearch.value = "";
      el.clearSearchBtn.classList.add("hidden");
      renderView();
      el.librarySearch.focus();
    });

    const triggerUpload = () => el.fileInput.click();
    el.headerUploadBtn.addEventListener("click", openAddSheet);
    el.welcomeUploadBtn.addEventListener("click", triggerUpload);
    if (el.welcomeGdocsBtn) {
      el.welcomeGdocsBtn.addEventListener("click", () => openGoogleDocsModal(""));
    }
    el.emptyShelfUploadBtn.addEventListener("click", () => {
      if (state.filter === "audio" || state.drillShelf === "audio") {
        openAudiobookModal();
      } else {
        openAddSheet();
      }
    });
    el.profileUploadBtn.addEventListener("click", triggerUpload);
    if (el.profileGdocsBtn) {
      el.profileGdocsBtn.addEventListener("click", () => openGoogleDocsModal(""));
    }
    if (el.profileAudiobookBtn) {
      el.profileAudiobookBtn.addEventListener("click", openAudiobookModal);
    }

    // Add to Library Bottom Sheet
    if (el.addSheet) {
      el.addSheet.addEventListener("click", (e) => {
        if (e.target === el.addSheet) closeAddSheet();
      });
    }
    if (el.addSheetClose) el.addSheetClose.addEventListener("click", closeAddSheet);
    if (el.addSheetFileBtn) {
      el.addSheetFileBtn.addEventListener("click", () => {
        closeAddSheet();
        triggerUpload();
      });
    }
    if (el.addSheetGdocsBtn) {
      el.addSheetGdocsBtn.addEventListener("click", () => {
        closeAddSheet();
        openGoogleDocsModal("");
      });
    }
    if (el.addSheetAudioBtn) {
      el.addSheetAudioBtn.addEventListener("click", () => {
        closeAddSheet();
        openAudiobookModal();
      });
    }

    // Native <dialog> Google Docs Import Modal
    if (el.gdocsCloseBtn) el.gdocsCloseBtn.addEventListener("click", closeGoogleDocsModal);
    if (el.gdocsCancelBtn) el.gdocsCancelBtn.addEventListener("click", closeGoogleDocsModal);
    if (el.gdocsPasteBtn) el.gdocsPasteBtn.addEventListener("click", pasteGoogleDocsLink);
    if (el.gdocsUrlInput) {
      el.gdocsUrlInput.addEventListener("input", () => setGdocsError(""));
    }
    if (el.gdocsForm) {
      el.gdocsForm.addEventListener("submit", (e) => {
        e.preventDefault();
        submitGoogleDocsImport();
      });
    }
    // Light-dismiss fallback for WebViews without native dialog closedby="any"
    if (el.gdocsModal && !("closedBy" in HTMLDialogElement.prototype)) {
      let pressedOutside = false;
      const isOutsideDialog = (e) => {
        const r = el.gdocsModal.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      el.gdocsModal.addEventListener("pointerdown", (e) => {
        pressedOutside = isOutsideDialog(e);
      });
      el.gdocsModal.addEventListener("pointerup", (e) => {
        if (pressedOutside && isOutsideDialog(e)) closeGoogleDocsModal();
      });
    }
    el.fileInput.addEventListener("change", () => uploadFiles(el.fileInput.files));

    if (el.audioFileInput) {
      el.audioFileInput.addEventListener("change", () => {
        const picked = Array.from(el.audioFileInput.files || []);
        if (picked.length === 0) return;
        if (state.audioAppendBookId) {
          appendTracksToAudiobook(state.audioAppendBookId, picked);
          return;
        }
        state.audiobookPendingFiles = picked;
        renderAudiobookPendingFiles();
      });
    }

    // Audiobook Upload Modal
    if (el.audiobookPickBtn) {
      el.audiobookPickBtn.addEventListener("click", () => {
        state.audioAppendBookId = null;
        el.audioFileInput.value = "";
        el.audioFileInput.click();
      });
    }
    if (el.audiobookCancel) {
      el.audiobookCancel.addEventListener("click", () => {
        el.audiobookModal.classList.add("hidden");
        state.audiobookPendingFiles = [];
      });
    }
    if (el.audiobookModal) {
      el.audiobookModal.addEventListener("click", (e) => {
        if (e.target === el.audiobookModal) {
          el.audiobookModal.classList.add("hidden");
          state.audiobookPendingFiles = [];
        }
      });
    }
    if (el.audiobookForm) {
      el.audiobookForm.addEventListener("submit", (e) => {
        e.preventDefault();
        submitAudiobookModalUpload();
      });
    }

    // Audiobook Full Player Controls
    if (el.audioPlayBtn) el.audioPlayBtn.addEventListener("click", toggleAudioPlayPause);
    if (el.audioRewBtn) el.audioRewBtn.addEventListener("click", () => skipAudioSeconds(-15));
    if (el.audioFwdBtn) el.audioFwdBtn.addEventListener("click", () => skipAudioSeconds(30));
    if (el.audioPrevBtn) el.audioPrevBtn.addEventListener("click", () => stepAudioChapter(-1));
    if (el.audioNextBtn) el.audioNextBtn.addEventListener("click", () => stepAudioChapter(1));
    if (el.audioSpeedBtn) el.audioSpeedBtn.addEventListener("click", cycleAudioSpeed);
    if (el.audioSleepBtn) el.audioSleepBtn.addEventListener("click", cycleAudioSleepTimer);
    if (el.audioChaptersBtn) {
      el.audioChaptersBtn.addEventListener("click", () => {
        switchDrawerTab("toc");
        toggleDrawer(true);
      });
    }
    if (el.audioBookmarkBtn) el.audioBookmarkBtn.addEventListener("click", addAudioBookmark);

    if (el.audioScrubber) {
      el.audioScrubber.addEventListener("input", () => {
        if (!state.audioBook) return;
        state.audioScrubbing = true;
        const dur = getAudioDurationForTrack(state.audioBook, state.audioTrackIndex);
        const frac = (Number(el.audioScrubber.value) || 0) / 1000;
        const previewSecs = dur * frac;
        el.audioTimeElapsed.textContent = formatDurationClock(previewSecs);
        el.audioTimeRemaining.textContent =
          dur > 0 ? `-${formatDurationClock(Math.max(0, dur - previewSecs))}` : "--:--";
      });
      el.audioScrubber.addEventListener("change", () => {
        state.audioScrubbing = false;
        if (!state.audioBook) return;
        const dur = getAudioDurationForTrack(state.audioBook, state.audioTrackIndex);
        const frac = (Number(el.audioScrubber.value) || 0) / 1000;
        if (dur > 0) {
          el.audioEl.currentTime = Math.min(dur - 0.1, Math.max(0, dur * frac));
        }
        updateAudioPlayerUI();
        saveAudioProgressNow(false);
      });
    }

    // Floating Audio Mini-Player Controls
    if (el.miniAudioOpen) {
      el.miniAudioOpen.addEventListener("click", () => {
        if (state.audioBook) openBook(state.audioBook.summary.id);
      });
    }
    if (el.miniAudioRew) el.miniAudioRew.addEventListener("click", () => skipAudioSeconds(-15));
    if (el.miniAudioPlay) el.miniAudioPlay.addEventListener("click", toggleAudioPlayPause);
    if (el.miniAudioClose) {
      el.miniAudioClose.addEventListener("click", () => stopAndCloseAudioSession(true));
    }

    // Persistent <audio> Element Lifecycle Events
    if (el.audioEl) {
      el.audioEl.addEventListener("loadedmetadata", () => {
        if (!state.audioBook) return;
        const dur = Number(el.audioEl.duration) || 0;
        const track = (state.audioBook.content.audio_tracks || [])[state.audioTrackIndex];
        if (dur > 0 && track && Math.abs((track.duration_secs || 0) - dur) > 2) {
          track.duration_secs = dur;
          fetch(`/api/books/${encodeURIComponent(state.audioBook.summary.id)}/audio-duration`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ track_index: state.audioTrackIndex, duration_secs: dur }),
          }).catch(() => {});
        }
        if (typeof state.audioPendingSeekSecs === "number") {
          el.audioEl.currentTime = dur > 0 ? Math.min(dur - 0.2, Math.max(0, state.audioPendingSeekSecs)) : state.audioPendingSeekSecs;
          state.audioPendingSeekSecs = null;
        } else if (typeof state.audioPendingSeekFrac === "number" && dur > 0) {
          el.audioEl.currentTime = Math.min(dur - 0.2, Math.max(0, state.audioPendingSeekFrac * dur));
          state.audioPendingSeekFrac = null;
        }
        el.audioEl.playbackRate = Number(state.prefs.audioSpeed) || 1.0;
        updateAudioPlayerUI();
        if (state.audioAutoPlayOnLoad) {
          state.audioAutoPlayOnLoad = false;
          el.audioEl.play().catch(() => {});
        }
      });

      el.audioEl.addEventListener("timeupdate", () => {
        if (!state.audioBook) return;
        const secFloor = Math.floor(Number(el.audioEl.currentTime) || 0);
        if (secFloor !== state.lastAudioRenderedSec) {
          state.lastAudioRenderedSec = secFloor;
          updateAudioPlayerUI();
        }
        const now = Date.now();
        if (now - state.audioLastSaveTime >= 4500) {
          state.audioLastSaveTime = now;
          saveAudioProgressNow(false);
        }
      });

      el.audioEl.addEventListener("play", () => {
        if (state.ttsActive) stopTts();
        if ("mediaSession" in navigator) {
          try {
            navigator.mediaSession.playbackState = "playing";
          } catch (_) {}
        }
        updateAudioPlayerUI();
      });

      el.audioEl.addEventListener("pause", () => {
        if ("mediaSession" in navigator) {
          try {
            navigator.mediaSession.playbackState = "paused";
          } catch (_) {}
        }
        updateAudioPlayerUI();
        if (state.audioBook) saveAudioProgressNow(false);
      });

      el.audioEl.addEventListener("ended", () => {
        if (!state.audioBook) return;
        if (state.audioSleepEndTime === -1) {
          clearAudioSleepTimer();
          showToast("Sleep timer paused at end of track");
          updateAudioPlayerUI();
          saveAudioProgressNow(false);
          return;
        }
        const tracks = state.audioBook.content.audio_tracks || [];
        if (state.audioTrackIndex + 1 < tracks.length) {
          loadAudioTrack(state.audioTrackIndex + 1, true, 0);
          saveAudioProgressNow(false);
        } else {
          updateAudioPlayerUI();
          saveAudioProgressNow(false);
          showToast(`Finished "${state.audioBook.summary.title}"`, "success");
        }
      });

      el.audioEl.addEventListener("error", () => {
        if (state.audioBook && el.audioEl.src) {
          showToast("Audio playback error — format may not be supported on this device", "error");
        }
      });
    }

    el.welcomeThemeBtn.addEventListener("click", toggleTheme);
    el.themeToggleReader.addEventListener("click", toggleTheme);
    if (el.headerThemeBtn) {
      el.headerThemeBtn.addEventListener("click", () => {
        triggerHaptic();
        toggleTheme();
      });
    }

    el.headerMoreBtn.addEventListener("click", openOptionsSheet);
    el.layoutToggleBtn.addEventListener("click", () =>
      setLayout(state.layout === "list" ? "grid" : "list")
    );

    // Format filter pills
    el.filterPillBar.querySelectorAll(".mono-pill[data-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.filter = btn.getAttribute("data-filter") || "all";
        renderView();
      });
    });

    // Collections filter pills
    el.collectionsPillBar.querySelectorAll(".mono-pill[data-col-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.colFilter = btn.getAttribute("data-col-filter") || "all";
        renderView();
      });
    });
    el.collectionsNewPill.addEventListener("click", () => openGroupModal({ mode: "create" }));
    el.profileNewGroupBtn.addEventListener("click", () => openGroupModal({ mode: "create" }));

    // Discover Public Domain Sources
    el.discoverPillBar.querySelectorAll(".mono-pill[data-discover-source]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextSrc = btn.getAttribute("data-discover-source") || "gutenberg";
        if (nextSrc !== state.discoverSource) {
          state.discoverSource = nextSrc;
          state.discoverQuery = "";
          el.discoverSearchInput.value = "";
          state.discoverPage = 1;
          state.discoverItems = [];
          state.discoverLoadedKey = "";
          state.opdsStack = [];
          state.opdsSubsections = [];
        }
        renderView();
      });
    });

    el.discoverSearchForm.addEventListener("submit", (e) => {
      e.preventDefault();
      state.discoverQuery = el.discoverSearchInput.value.trim();
      state.discoverPage = 1;
      state.discoverLoadedKey = "";
      renderDiscoverTab();
    });

    el.discoverTopicsBar.querySelectorAll(".topic-chip").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.discoverTopic = btn.getAttribute("data-topic") || "";
        state.discoverPage = 1;
        state.discoverLoadedKey = "";
        renderDiscoverTab();
      });
    });

    el.discoverRetryBtn.addEventListener("click", () => {
      state.discoverLoadedKey = "";
      renderDiscoverTab();
    });
    el.discoverErrorRetry.addEventListener("click", () => {
      state.discoverLoadedKey = "";
      loadDiscoverCatalog(false);
    });
    el.discoverGoLibraryBtn.addEventListener("click", () => {
      state.tab = "library";
      state.drillShelf = null;
      renderView();
    });
    el.discoverLoadMoreBtn.addEventListener("click", () => loadDiscoverCatalog(true));

    // Automatic bottom infinite scroll for Discover catalog
    if (el.discoverSentinel && "IntersectionObserver" in window) {
      const discoverObserver = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (
              entry.isIntersecting &&
              state.tab === "discover" &&
              !state.currentBook &&
              (state.discoverSource === "gutenberg" || state.discoverSource === "librivox") &&
              state.discoverHasNext &&
              !state.discoverLoading &&
              state.discoverItems.length > 0 &&
              isDeviceOnline()
            ) {
              loadDiscoverCatalog(true);
            }
          }
        },
        { rootMargin: "320px 0px" }
      );
      discoverObserver.observe(el.discoverSentinel);
    }

    // OPDS Catalog Controls & Modal
    el.opdsBackBtn.addEventListener("click", () => {
      if (state.opdsStack.length > 0) {
        state.opdsStack.pop();
        state.discoverLoadedKey = "";
        state.opdsSubsections = [];
        state.discoverItems = [];
        renderDiscoverTab();
      }
    });
    el.opdsAddBtn.addEventListener("click", () => {
      el.opdsNameInput.value = "";
      el.opdsUrlInput.value = "";
      el.opdsModal.classList.remove("hidden");
      requestAnimationFrame(() => el.opdsNameInput.focus());
    });
    el.opdsCancel.addEventListener("click", () => el.opdsModal.classList.add("hidden"));
    el.opdsModal.addEventListener("click", (e) => {
      if (e.target === el.opdsModal) el.opdsModal.classList.add("hidden");
    });
    el.opdsForm.addEventListener("submit", (e) => {
      e.preventDefault();
      const name = el.opdsNameInput.value.trim();
      const url = el.opdsUrlInput.value.trim();
      if (!name || !url) return;
      state.opdsFeeds.push({ name, url });
      saveOpdsFeeds();
      el.opdsModal.classList.add("hidden");
      renderOpdsPanel();
      showToast(`Added "${name}"`);
    });

    window.addEventListener("offline", () => {
      if (state.tab === "discover" && !state.currentBook) {
        showDiscoverOfflineState();
      }
      renderDriveSyncCard();
    });
    window.addEventListener("online", () => {
      if (state.tab === "discover" && !state.currentBook) {
        state.discoverLoadedKey = "";
        renderDiscoverTab();
      }
      renderDriveSyncCard();
      scheduleDriveAutoSync(2500);
    });

    el.clearFiltersBtn.addEventListener("click", () => {
      state.filter = "all";
      state.searchQuery = "";
      el.librarySearch.value = "";
      el.clearSearchBtn.classList.add("hidden");
      renderView();
    });

    // In-App GitHub Release Update Controls
    if (el.updateBannerInfo) el.updateBannerInfo.addEventListener("click", openUpdateNotesModal);
    if (el.updateChangelogBtn) el.updateChangelogBtn.addEventListener("click", openUpdateNotesModal);
    if (el.updateStayBtn) el.updateStayBtn.addEventListener("click", dismissCurrentUpdate);
    if (el.updateNowBtn) el.updateNowBtn.addEventListener("click", triggerUpdateInstall);
    if (el.profileCheckUpdateBtn) {
      el.profileCheckUpdateBtn.addEventListener("click", () => checkAppUpdate(true));
    }
    if (el.profileChangelogBtn) el.profileChangelogBtn.addEventListener("click", openUpdateNotesModal);
    if (el.profileStayBtn) el.profileStayBtn.addEventListener("click", dismissCurrentUpdate);
    if (el.profileUpdateNowBtn) el.profileUpdateNowBtn.addEventListener("click", triggerUpdateInstall);
    if (el.updateNotesClose) {
      el.updateNotesClose.addEventListener("click", () => el.updateNotesModal.classList.add("hidden"));
    }
    if (el.updateNotesStay) el.updateNotesStay.addEventListener("click", dismissCurrentUpdate);
    if (el.updateNotesInstall) el.updateNotesInstall.addEventListener("click", triggerUpdateInstall);
    if (el.updateNotesModal) {
      el.updateNotesModal.addEventListener("click", (e) => {
        if (e.target === el.updateNotesModal) el.updateNotesModal.classList.add("hidden");
      });
    }

    // Google Drive Sync Controls (Profile Tab)
    if (el.driveSigninBtn) {
      el.driveSigninBtn.addEventListener("click", () => {
        if (!hasNativeDriveSync()) return;
        if (!isDeviceOnline()) {
          showToast("Internet connection required to connect Google Drive", "error");
          return;
        }
        try {
          window.VellumAndroid.driveSignIn();
        } catch (_) {
          showToast("Could not launch Google sign-in", "error");
        }
      });
    }
    if (el.driveSyncNowBtn) {
      el.driveSyncNowBtn.addEventListener("click", () => triggerDriveSync(false));
    }
    if (el.driveSignoutBtn) {
      el.driveSignoutBtn.addEventListener("click", () => {
        if (!hasNativeDriveSync()) return;
        try {
          window.VellumAndroid.driveSignOut();
        } catch (_) {}
      });
    }
    if (el.driveAutoSeg) {
      el.driveAutoSeg.querySelectorAll("[data-drive-auto]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const nextAuto = btn.getAttribute("data-drive-auto") === "true";
          const curFiles = Boolean(state.driveStatus?.sync_book_files);
          const curAudioFiles = Boolean(state.driveStatus?.sync_audio_files);
          if (hasNativeDriveSync()) {
            window.VellumAndroid.driveSetOptions(nextAuto, curFiles, curAudioFiles);
            refreshDriveStatus();
          }
        });
      });
    }
    if (el.driveFilesSeg) {
      el.driveFilesSeg.querySelectorAll("[data-drive-files]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const nextFiles = btn.getAttribute("data-drive-files") === "true";
          const curAuto = state.driveStatus?.auto_sync !== false;
          const curAudioFiles = Boolean(state.driveStatus?.sync_audio_files);
          if (hasNativeDriveSync()) {
            window.VellumAndroid.driveSetOptions(curAuto, nextFiles, curAudioFiles);
            refreshDriveStatus();
            if (nextFiles && isDeviceOnline()) {
              showToast("E-book file sync enabled — syncing now...");
              triggerDriveSync(false);
            }
          }
        });
      });
    }
    if (el.driveAudioFilesSeg) {
      el.driveAudioFilesSeg.querySelectorAll("[data-drive-audio-files]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const nextAudioFiles = btn.getAttribute("data-drive-audio-files") === "true";
          const curAuto = state.driveStatus?.auto_sync !== false;
          const curFiles = Boolean(state.driveStatus?.sync_book_files);
          if (hasNativeDriveSync()) {
            window.VellumAndroid.driveSetOptions(curAuto, curFiles, nextAudioFiles);
            refreshDriveStatus();
            if (nextAudioFiles && isDeviceOnline()) {
              showToast("Audiobook file sync enabled — syncing now...");
              triggerDriveSync(false);
            } else if (!nextAudioFiles) {
              showToast("Audiobook file uploads disabled (listening progress still syncs)");
            }
          }
        });
      });
    }

    // Profile tab settings
    document.querySelectorAll("#profile-theme-seg [data-theme-choice]").forEach((btn) => {
      btn.addEventListener("click", () => {
        applyTheme(btn.getAttribute("data-theme-choice"), true);
      });
    });
    document.querySelectorAll("#profile-layout-seg [data-layout]").forEach((btn) => {
      btn.addEventListener("click", () => {
        setLayout(btn.getAttribute("data-layout"));
      });
    });
    document.querySelectorAll("[data-profile-setting]").forEach((group) => {
      const setting = group.getAttribute("data-profile-setting");
      group.querySelectorAll(".seg-pill-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          state.prefs[setting] = btn.getAttribute("data-val");
          savePrefs();
          applyPrefs();
        });
      });
    });

    document.querySelectorAll("[data-profile-bool]").forEach((group) => {
      const setting = group.getAttribute("data-profile-bool");
      group.querySelectorAll(".seg-pill-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          state.prefs[setting] = btn.getAttribute("data-val") === "true";
          savePrefs();
          applyPrefs();
        });
      });
    });

    // Header Options Sheet
    el.optionsSheet.addEventListener("click", (e) => {
      if (e.target === el.optionsSheet) closeOptionsSheet();
    });
    el.optionsSheetClose.addEventListener("click", closeOptionsSheet);
    el.sortOptionsGrid.querySelectorAll("[data-sort]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.sortBy = btn.getAttribute("data-sort") || "recent";
        closeOptionsSheet();
        renderView();
      });
    });
    el.sheetLayoutBtn.addEventListener("click", () => {
      setLayout(state.layout === "list" ? "grid" : "list");
      closeOptionsSheet();
    });
    el.sheetThemeBtn.addEventListener("click", () => {
      toggleTheme();
      closeOptionsSheet();
    });
    if (el.sheetImportGdocsBtn) {
      el.sheetImportGdocsBtn.addEventListener("click", () => {
        closeOptionsSheet();
        openGoogleDocsModal("");
      });
    }
    if (el.sheetUploadAudiobookBtn) {
      el.sheetUploadAudiobookBtn.addEventListener("click", () => {
        closeOptionsSheet();
        openAudiobookModal();
      });
    }
    el.sheetNewGroupBtn.addEventListener("click", () => {
      closeOptionsSheet();
      openGroupModal({ mode: "create" });
    });
    el.sheetRenameGroupBtn.addEventListener("click", () => {
      if (state.drillShelf && state.drillShelf.startsWith("group:")) {
        const oldName = state.drillShelf.slice(6);
        closeOptionsSheet();
        openGroupModal({ mode: "rename", oldName });
      }
    });
    el.sheetDeleteGroupBtn.addEventListener("click", () => {
      if (state.drillShelf && state.drillShelf.startsWith("group:")) {
        const name = state.drillShelf.slice(6);
        closeOptionsSheet();
        promptConfirm({
          type: "group",
          idOrName: name,
          title: `Delete "${name}"?`,
          message: "Books inside this group will stay safely in your library.",
        });
      }
    });

    // Book Action Sheet
    el.bookSheet.addEventListener("click", (e) => {
      if (e.target === el.bookSheet) closeBookSheet();
    });
    el.bookSheetClose.addEventListener("click", closeBookSheet);
    el.bookSheetRead.addEventListener("click", () => {
      const book = state.activeBookForSheet;
      closeBookSheet();
      if (book) openBook(book.id);
    });
    el.bookSheetFav.addEventListener("click", () => {
      const book = state.activeBookForSheet;
      closeBookSheet();
      if (book) toggleFavorite(book);
    });
    el.bookSheetGroups.addEventListener("click", () => {
      const book = state.activeBookForSheet;
      closeBookSheet();
      if (book) openAssignGroupsModal(book);
    });
    el.bookSheetEdit.addEventListener("click", () => {
      const book = state.activeBookForSheet;
      closeBookSheet();
      if (book) openEditBookModal(book);
    });
    if (el.bookSheetAddTracks) {
      el.bookSheetAddTracks.addEventListener("click", () => {
        const book = state.activeBookForSheet;
        closeBookSheet();
        if (book && book.format === "audio") {
          state.audioAppendBookId = book.id;
          el.audioFileInput.value = "";
          el.audioFileInput.click();
        }
      });
    }
    el.bookSheetProgress.addEventListener("click", () => {
      const book = state.activeBookForSheet;
      closeBookSheet();
      if (book) toggleBookFinishedOrReset(book);
    });
    el.bookSheetDelete.addEventListener("click", () => {
      const book = state.activeBookForSheet;
      closeBookSheet();
      if (book) {
        promptConfirm({
          type: "book",
          idOrName: book.id,
          title: "Remove book from library?",
          message: `Remove "${book.title}" and its bookmarks permanently from Vellum?`,
        });
      }
    });

    // Swipe-down-to-dismiss gesture for bottom sheets
    const bindSheetSwipeDismiss = (backdropEl, closeFn) => {
      if (!backdropEl) return;
      const card = backdropEl.querySelector(".sheet-card");
      if (!card) return;
      let startY = 0;
      let startX = 0;
      let dragging = false;
      let lastDy = 0;

      card.addEventListener(
        "touchstart",
        (e) => {
          if (e.touches.length !== 1 || card.scrollTop > 2) return;
          startY = e.touches[0].clientY;
          startX = e.touches[0].clientX;
          dragging = true;
          lastDy = 0;
        },
        { passive: true }
      );

      card.addEventListener(
        "touchmove",
        (e) => {
          if (!dragging || e.touches.length !== 1) return;
          const dy = e.touches[0].clientY - startY;
          const dx = e.touches[0].clientX - startX;
          if (dy <= 0 || Math.abs(dx) > dy) {
            if (lastDy > 0) {
              lastDy = 0;
              card.style.transform = "";
              card.classList.remove("dragging");
            }
            if (dy < -6) dragging = false;
            return;
          }
          if (card.scrollTop > 2) {
            dragging = false;
            return;
          }
          e.preventDefault();
          lastDy = dy;
          card.classList.add("dragging");
          card.style.transform = `translate3d(0, ${dy.toFixed(1)}px, 0)`;
        },
        { passive: false }
      );

      const finishDrag = () => {
        if (!dragging) return;
        dragging = false;
        card.classList.remove("dragging");
        card.style.transform = "";
        if (lastDy > 84) {
          triggerHaptic();
          closeFn();
        }
        lastDy = 0;
      };

      card.addEventListener("touchend", finishDrag, { passive: true });
      card.addEventListener("touchcancel", finishDrag, { passive: true });
    };

    bindSheetSwipeDismiss(el.addSheet, closeAddSheet);
    bindSheetSwipeDismiss(el.optionsSheet, closeOptionsSheet);
    bindSheetSwipeDismiss(el.bookSheet, closeBookSheet);

    // Bookmark Note Modal
    if (el.bookmarkNoteCancel) {
      el.bookmarkNoteCancel.addEventListener("click", () => {
        el.bookmarkNoteModal.classList.add("hidden");
        state.editingBookmarkId = null;
      });
    }
    if (el.bookmarkNoteModal) {
      el.bookmarkNoteModal.addEventListener("click", (e) => {
        if (e.target === el.bookmarkNoteModal) {
          el.bookmarkNoteModal.classList.add("hidden");
          state.editingBookmarkId = null;
        }
      });
    }
    if (el.bookmarkNoteForm) {
      el.bookmarkNoteForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        if (!state.editingBookmarkId) return;
        const bmId = state.editingBookmarkId;
        const label = (el.bookmarkLabelInput?.value || "").trim();
        const note = (el.bookmarkNoteInput?.value || "").trim();
        try {
          await saveBookmarkNoteApi(bmId, label, note);
          el.bookmarkNoteModal.classList.add("hidden");
          state.editingBookmarkId = null;
        } catch (err) {
          showToast(err.message || "Could not save bookmark note", "error");
        }
      });
    }

    // Group Create / Rename Modal
    el.groupModalCancel.addEventListener("click", () => el.groupModal.classList.add("hidden"));
    el.groupModal.addEventListener("click", (e) => {
      if (e.target === el.groupModal) el.groupModal.classList.add("hidden");
    });
    el.groupModalForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const name = el.groupNameInput.value.trim();
      if (!name) return;
      try {
        if (state.groupModalMode?.mode === "rename") {
          await renameGroupApi(state.groupModalMode.oldName, name);
          showToast(`Renamed to "${name}"`);
        } else {
          await createGroupApi(name);
          showToast(`Created group "${name}"`);
        }
        el.groupModal.classList.add("hidden");
      } catch (err) {
        showToast(err.message || "Could not save group", "error");
      }
    });

    // Assign Book to Groups Modal
    el.assignModalCancel.addEventListener("click", () => el.assignGroupsModal.classList.add("hidden"));
    el.assignGroupsModal.addEventListener("click", (e) => {
      if (e.target === el.assignGroupsModal) el.assignGroupsModal.classList.add("hidden");
    });
    el.quickCreateGroupForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const name = el.quickGroupInput.value.trim();
      if (!name) return;
      try {
        await createGroupApi(name);
        state.assignSelectedGroups.add(name);
        el.quickGroupInput.value = "";
        renderAssignGroupsList();
      } catch (err) {
        showToast(err.message || "Could not create group", "error");
      }
    });
    el.assignModalSave.addEventListener("click", async () => {
      if (!state.assignBookId) return;
      const groupsArr = Array.from(state.assignSelectedGroups);
      el.assignGroupsModal.classList.add("hidden");
      await saveBookGroups(state.assignBookId, groupsArr);
      state.assignBookId = null;
    });

    // Edit Book Info Modal
    el.editBookCancel.addEventListener("click", () => el.editBookModal.classList.add("hidden"));
    el.editBookModal.addEventListener("click", (e) => {
      if (e.target === el.editBookModal) el.editBookModal.classList.add("hidden");
    });
    el.editBookForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!state.editBookId) return;
      const title = el.editBookTitleInput.value.trim();
      const author = el.editBookAuthorInput.value.trim();
      if (!title || !author) return;
      try {
        await updateBookInfoApi(state.editBookId, title, author);
        el.editBookModal.classList.add("hidden");
        state.editBookId = null;
      } catch (err) {
        showToast(err.message || "Could not update book info", "error");
      }
    });

    // Go To Page / Chapter Quick-Jump Modal
    el.gotoCancel.addEventListener("click", () => el.gotoModal.classList.add("hidden"));
    el.gotoModal.addEventListener("click", (e) => {
      if (e.target === el.gotoModal) el.gotoModal.classList.add("hidden");
    });
    el.gotoForm.addEventListener("submit", (e) => {
      e.preventDefault();
      if (!state.currentBook) return;
      const raw = Number(el.gotoInput.value);
      if (Number.isNaN(raw)) return;
      el.gotoModal.classList.add("hidden");

      const isOrigPdf = state.currentBook.content.format === "pdf" && state.pdfViewMode === "original";
      const total = isOrigPdf
        ? Math.max(1, state.pdfPageCount || state.currentBook.content.chapters.length)
        : Math.max(1, (state.currentBook.content.chapters || []).length);

      if (total <= 1) {
        const pct = Math.min(100, Math.max(0, raw));
        const area = el.readerScrollArea;
        const maxScroll = area.scrollHeight - area.clientHeight;
        area.scrollTo({ top: maxScroll > 0 ? (pct / 100) * maxScroll : 0, behavior: "smooth" });
        scheduleProgressSave();
      } else {
        const idx = Math.min(total - 1, Math.max(0, Math.round(raw) - 1));
        jumpToChapter(idx, null, 0);
        saveProgressNow(false);
      }
    });

    // Delete Confirm Modal
    el.confirmCancelBtn.addEventListener("click", () => {
      state.pendingConfirm = null;
      el.confirmModal.classList.add("hidden");
    });
    el.confirmModal.addEventListener("click", (e) => {
      if (e.target === el.confirmModal) {
        state.pendingConfirm = null;
        el.confirmModal.classList.add("hidden");
      }
    });
    el.confirmDeleteBtn.addEventListener("click", async () => {
      const pending = state.pendingConfirm;
      state.pendingConfirm = null;
      el.confirmModal.classList.add("hidden");
      if (!pending) return;
      if (pending.type === "book") {
        await deleteBook(pending.idOrName);
      } else if (pending.type === "group") {
        await deleteGroupApi(pending.idOrName);
      }
    });

    // Illustration Lightbox
    if (el.imageLightboxClose) {
      el.imageLightboxClose.addEventListener("click", closeImageLightbox);
    }
    if (el.imageLightbox) {
      el.imageLightbox.addEventListener("click", (e) => {
        if (e.target === el.imageLightbox || e.target.classList.contains("lightbox-stage")) {
          closeImageLightbox();
        }
      });
    }

    // Drag & Drop File Upload
    window.addEventListener("dragenter", (e) => {
      if (!e.dataTransfer || !Array.from(e.dataTransfer.types).includes("Files")) return;
      e.preventDefault();
      state.dragDepth += 1;
      el.dropOverlay.classList.remove("hidden");
    });
    window.addEventListener("dragover", (e) => {
      if (!e.dataTransfer || !Array.from(e.dataTransfer.types).includes("Files")) return;
      e.preventDefault();
    });
    window.addEventListener("dragleave", (e) => {
      if (!e.dataTransfer || !Array.from(e.dataTransfer.types).includes("Files")) return;
      state.dragDepth = Math.max(0, state.dragDepth - 1);
      if (state.dragDepth === 0) el.dropOverlay.classList.add("hidden");
    });
    window.addEventListener("drop", (e) => {
      if (!e.dataTransfer || !Array.from(e.dataTransfer.types).includes("Files")) return;
      e.preventDefault();
      state.dragDepth = 0;
      el.dropOverlay.classList.add("hidden");
      if (e.dataTransfer.files?.length) uploadFiles(e.dataTransfer.files);
    });

    // Reader controls
    el.backToLibraryBtn.addEventListener("click", switchToLibraryView);
    el.toggleDrawerBtn.addEventListener("click", () => toggleDrawer());
    el.closeDrawerBtn.addEventListener("click", () => toggleDrawer(false));
    if (el.drawerScrim) {
      el.drawerScrim.addEventListener("click", () => toggleDrawer(false));
    }
    if (el.readerTopCenter) {
      el.readerTopCenter.addEventListener("click", openGotoModal);
    }
    el.footerLocation.addEventListener("click", openGotoModal);

    el.readerDrawer.querySelectorAll("[data-drawer-tab]").forEach((btn) => {
      btn.addEventListener("click", () => switchDrawerTab(btn.getAttribute("data-drawer-tab")));
    });

    el.pdfModeToggle.querySelectorAll(".seg-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextMode = btn.getAttribute("data-pdf-mode");
        if (!nextMode || nextMode === state.pdfViewMode) return;
        state.pdfViewMode = nextMode;
        state.pendingRestoreScrollFrac = 0;
        renderReader();
        if (nextMode === "reflow") {
          el.readerScrollArea.scrollTop = 0;
        }
        setTimeout(() => saveProgressNow(false), 120);
      });
    });

    const stepPdfZoom = (delta) => {
      commitPdfZoom(state.pdfZoom + delta);
    };
    const resetPdfZoom = () => {
      commitPdfZoom(100);
    };
    const setPdfTone = (tone) => {
      state.prefs.pdfTone = tone || "day";
      savePrefs();
      applyNativePdfSettings();
    };

    el.pdfZoomOut.addEventListener("click", () => stepPdfZoom(-25));
    el.pdfZoomReset.addEventListener("click", resetPdfZoom);
    el.pdfZoomIn.addEventListener("click", () => stepPdfZoom(25));
    if (el.pdfPopZoomOut) el.pdfPopZoomOut.addEventListener("click", () => stepPdfZoom(-25));
    if (el.pdfPopZoomReset) el.pdfPopZoomReset.addEventListener("click", resetPdfZoom);
    if (el.pdfPopZoomIn) el.pdfPopZoomIn.addEventListener("click", () => stepPdfZoom(25));

    if (el.pdfCropBtn) {
      el.pdfCropBtn.addEventListener("click", () => setPdfCropMargins(!state.prefs.pdfCrop));
    }
    if (el.pdfLayoutBtn) {
      el.pdfLayoutBtn.addEventListener("click", () =>
        setPdfLayoutMode(state.prefs.pdfLayout === "paged" ? "scroll" : "paged")
      );
    }
    if (el.pdfToneSeg) {
      el.pdfToneSeg.querySelectorAll("[data-pdf-tone]").forEach((btn) => {
        btn.addEventListener("click", () => setPdfTone(btn.getAttribute("data-pdf-tone")));
      });
    }
    if (el.pdfTonePopSeg) {
      el.pdfTonePopSeg.querySelectorAll("[data-pdf-tone]").forEach((btn) => {
        btn.addEventListener("click", () => setPdfTone(btn.getAttribute("data-pdf-tone")));
      });
    }
    if (el.pdfLayoutSeg) {
      el.pdfLayoutSeg.querySelectorAll("[data-pdf-layout]").forEach((btn) => {
        btn.addEventListener("click", () => setPdfLayoutMode(btn.getAttribute("data-pdf-layout")));
      });
    }
    if (el.pdfCropSeg) {
      el.pdfCropSeg.querySelectorAll("[data-pdf-crop]").forEach((btn) => {
        btn.addEventListener("click", () =>
          setPdfCropMargins(btn.getAttribute("data-pdf-crop") === "true")
        );
      });
    }

    // Unified 60fps GPU Pinch-to-Zoom, Double-Tap Zoom, Paged Swipe & Immersive Tap for Original PDF
    {
      let pinchActive = false;
      let pinchStartDist = 0;
      let pinchStartZoom = 100;
      let pinchLiveZoom = 100;
      let pinchStartMidX = 0;
      let pinchStartMidY = 0;
      let pinchLastMidX = 0;
      let pinchLastMidY = 0;
      let lastPinchEndTime = 0;

      let tapStartX = 0;
      let tapStartY = 0;
      let tapStartTime = 0;
      let hadMultiTouch = false;
      let touchWasScrolling = false;
      let singleTapTimer = null;
      let lastPdfTapTime = 0;
      let lastPdfTapX = 0;
      let lastPdfTapY = 0;

      const finishPinch = () => {
        if (!pinchActive) return;
        pinchActive = false;
        lastPinchEndTime = Date.now();
        el.nativePdfPages.classList.remove("pinching");
        el.nativePdfPages.style.transform = "";
        el.nativePdfPages.style.transformOrigin = "";
        commitPdfZoom(
          pinchLiveZoom,
          pinchStartMidX,
          pinchStartMidY,
          pinchLastMidX,
          pinchLastMidY,
          160
        );
      };

      el.nativePdfScroll.addEventListener(
        "touchstart",
        (e) => {
          if (e.touches.length === 2) {
            if (singleTapTimer) {
              clearTimeout(singleTapTimer);
              singleTapTimer = null;
            }
            hadMultiTouch = true;
            pinchActive = true;
            const t0 = e.touches[0];
            const t1 = e.touches[1];
            pinchStartDist = Math.hypot(t0.clientX - t1.clientX, t0.clientY - t1.clientY);
            pinchStartZoom = state.pdfZoom;
            pinchLiveZoom = state.pdfZoom;
            pinchStartMidX = (t0.clientX + t1.clientX) / 2;
            pinchStartMidY = (t0.clientY + t1.clientY) / 2;
            pinchLastMidX = pinchStartMidX;
            pinchLastMidY = pinchStartMidY;

            const pagesRect = el.nativePdfPages.getBoundingClientRect();
            const originX = pinchStartMidX - pagesRect.left;
            const originY = pinchStartMidY - pagesRect.top;
            el.nativePdfPages.style.transformOrigin = `${originX.toFixed(1)}px ${originY.toFixed(1)}px`;
            el.nativePdfPages.classList.add("pinching");
            return;
          }

          if (e.touches.length === 1) {
            hadMultiTouch = false;
            touchWasScrolling = Date.now() - state.pdfLastScrollTime < 140;
            tapStartX = e.touches[0].clientX;
            tapStartY = e.touches[0].clientY;
            tapStartTime = Date.now();
          }
        },
        { passive: true }
      );

      el.nativePdfScroll.addEventListener(
        "touchmove",
        (e) => {
          if (pinchActive && e.touches.length === 2 && pinchStartDist > 16) {
            e.preventDefault();
            const t0 = e.touches[0];
            const t1 = e.touches[1];
            const dist = Math.hypot(t0.clientX - t1.clientX, t0.clientY - t1.clientY);
            const curMidX = (t0.clientX + t1.clientX) / 2;
            const curMidY = (t0.clientY + t1.clientY) / 2;
            const rawZoom = Math.min(300, Math.max(100, pinchStartZoom * (dist / pinchStartDist)));
            const scale = rawZoom / pinchStartZoom;
            const panX = curMidX - pinchStartMidX;
            const panY = curMidY - pinchStartMidY;

            pinchLiveZoom = Math.round(rawZoom);
            pinchLastMidX = curMidX;
            pinchLastMidY = curMidY;
            el.nativePdfPages.style.transform = `translate3d(${panX.toFixed(1)}px, ${panY.toFixed(1)}px, 0) scale(${scale.toFixed(4)})`;
            updatePdfZoomLabels(pinchLiveZoom);
          }
        },
        { passive: false }
      );

      el.nativePdfScroll.addEventListener(
        "touchcancel",
        () => {
          if (pinchActive) finishPinch();
        },
        { passive: true }
      );

      el.nativePdfScroll.addEventListener(
        "touchend",
        (e) => {
          if (pinchActive && e.touches.length < 2) {
            finishPinch();
            return;
          }
          if (
            !state.currentBook ||
            state.pdfViewMode !== "original" ||
            hadMultiTouch ||
            e.changedTouches.length !== 1 ||
            Date.now() - lastPinchEndTime < 280
          ) {
            return;
          }

          const endTouch = e.changedTouches[0];
          const dx = endTouch.clientX - tapStartX;
          const dy = endTouch.clientY - tapStartY;
          const dt = Date.now() - tapStartTime;

          // Single-Page mode: horizontal swipe flips pages cleanly when at fit-width zoom
          if (
            state.prefs.pdfLayout === "paged" &&
            state.pdfZoom <= 100 &&
            dt < 520 &&
            Math.abs(dx) > 48 &&
            Math.abs(dx) > Math.abs(dy) * 1.35
          ) {
            if (dx < 0 && state.currentChapterIndex < state.pdfPageCount - 1) {
              scrollToPdfPage(state.currentChapterIndex + 1, 0, false);
              scheduleProgressSave();
            } else if (dx > 0 && state.currentChapterIndex > 0) {
              scrollToPdfPage(state.currentChapterIndex - 1, 0, false);
              scheduleProgressSave();
            }
            return;
          }

          // Suppress accidental tap when user just stopped momentum scrolling
          if (touchWasScrolling) return;

          if (dt < 260 && Math.abs(dx) < 12 && Math.abs(dy) < 12) {
            const target = e.target;
            if (target && target.closest("button, a, input, select")) return;
            if (state.drawerOpen || !el.typographyPopover.classList.contains("hidden")) return;

            const now = Date.now();
            const nearPrevTap = Math.hypot(tapStartX - lastPdfTapX, tapStartY - lastPdfTapY) < 46;
            if (now - lastPdfTapTime < 275 && nearPrevTap) {
              lastPdfTapTime = 0;
              if (singleTapTimer) {
                clearTimeout(singleTapTimer);
                singleTapTimer = null;
              }
              const targetZoom = state.pdfZoom > 110 ? 100 : 185;
              commitPdfZoom(targetZoom, tapStartX, tapStartY, tapStartX, tapStartY, 140);
              return;
            }

            lastPdfTapTime = now;
            lastPdfTapX = tapStartX;
            lastPdfTapY = tapStartY;
            const tapX = tapStartX;
            singleTapTimer = setTimeout(() => {
              singleTapTimer = null;
              const w = window.innerWidth || 1;
              const relX = tapX / w;
              if (state.prefs.pdfLayout === "paged" && state.pdfZoom <= 100) {
                if (relX <= 0.2) {
                  if (state.currentChapterIndex > 0) {
                    scrollToPdfPage(state.currentChapterIndex - 1, 0, false);
                    scheduleProgressSave();
                  }
                  return;
                }
                if (relX >= 0.8) {
                  if (state.currentChapterIndex < state.pdfPageCount - 1) {
                    scrollToPdfPage(state.currentChapterIndex + 1, 0, false);
                    scheduleProgressSave();
                  }
                  return;
                }
              }
              if (relX > 0.12 && relX < 0.88) {
                state.immersiveReader = !state.immersiveReader;
                el.readerView.classList.toggle("immersive", state.immersiveReader);
              }
            }, 240);
          }
        },
        { passive: true }
      );
    }

    el.nativePdfScroll.addEventListener(
      "scroll",
      () => {
        state.pdfLastScrollTime = Date.now();
        if (!state.currentBook || state.pdfViewMode !== "original" || state.isRestoringPosition) return;
        if (state.pdfScrollRaf) return;
        state.pdfScrollRaf = requestAnimationFrame(() => {
          state.pdfScrollRaf = 0;
          updateNativePdfStatus(true);
          scheduleProgressSave();
        });
      },
      { passive: true }
    );

    let pdfResizeTimer = null;
    window.addEventListener("resize", () => {
      if (!state.currentBook || state.pdfViewMode !== "original" || !state.pdfPageCount) return;
      if (pdfResizeTimer) clearTimeout(pdfResizeTimer);
      pdfResizeTimer = setTimeout(() => {
        pdfResizeTimer = null;
        computePdfBaseRenderWidth();
        schedulePdfPageWindow(true);
      }, 220);
    });

    // Interactive Chapter Progress Bar tap & drag scrubbing
    if (el.chapterProgressTrack) {
      let chDragging = false;
      const seekFromClientX = (clientX) => {
        const rect = el.chapterProgressTrack.getBoundingClientRect();
        if (rect.width <= 0) return;
        const frac = (clientX - rect.left) / rect.width;
        seekWithinCurrentChapter(frac);
      };
      el.chapterProgressTrack.addEventListener("pointerdown", (e) => {
        chDragging = true;
        try {
          el.chapterProgressTrack.setPointerCapture(e.pointerId);
        } catch (_) {}
        seekFromClientX(e.clientX);
      });
      el.chapterProgressTrack.addEventListener("pointermove", (e) => {
        if (!chDragging) return;
        seekFromClientX(e.clientX);
      });
      const endChapterDrag = () => {
        if (!chDragging) return;
        chDragging = false;
        saveProgressNow(false);
      };
      el.chapterProgressTrack.addEventListener("pointerup", endChapterDrag);
      el.chapterProgressTrack.addEventListener("pointercancel", endChapterDrag);
    }

    // ReadEra-style Bottom Scrubber Slider
    if (el.readerScrubber) {
      el.readerScrubber.addEventListener("input", () => {
        if (!state.currentBook) return;
        state.scrubberDragging = true;
        const val = Number(el.readerScrubber.value) || 0;
        const isOrigPdf = state.currentBook.content.format === "pdf" && state.pdfViewMode === "original";
        const total = isOrigPdf
          ? Math.max(1, state.pdfPageCount)
          : Math.max(1, (state.currentBook.content.chapters || []).length);

        if (total > 1) {
          const unit = isOrigPdf || state.currentBook.content.format === "pdf" ? "PAGE" : "CH";
          const pct = Math.min(100, Math.round(((val + 1) / total) * 100));
          const chObj = !isOrigPdf ? (state.currentBook.content.chapters || [])[val] : null;
          const previewLabel =
            chObj && chObj.title
              ? `${unit} ${val + 1} · ${chObj.title.slice(0, 26).toUpperCase()} (${pct}%)`
              : `${unit} ${val + 1} OF ${total} · ${pct}%`;
          el.footerLocation.textContent = `${unit} ${val + 1} OF ${total}`;
          el.footerPercent.textContent = `${pct}%`;
          el.readerProgressFill.style.width = `${pct}%`;
          if (el.scrubberTooltip) {
            el.scrubberTooltip.textContent = previewLabel;
            el.scrubberTooltip.classList.remove("hidden");
          }
        } else {
          el.footerPercent.textContent = `${val}%`;
          el.readerProgressFill.style.width = `${val}%`;
          if (el.scrubberTooltip) {
            el.scrubberTooltip.textContent = `${val}%`;
            el.scrubberTooltip.classList.remove("hidden");
          }
        }
      });

      el.readerScrubber.addEventListener("change", () => {
        state.scrubberDragging = false;
        if (el.scrubberTooltip) el.scrubberTooltip.classList.add("hidden");
        if (!state.currentBook) return;
        const val = Number(el.readerScrubber.value) || 0;
        const isOrigPdf = state.currentBook.content.format === "pdf" && state.pdfViewMode === "original";
        const total = isOrigPdf
          ? Math.max(1, state.pdfPageCount)
          : Math.max(1, (state.currentBook.content.chapters || []).length);

        if (total > 1) {
          jumpToChapter(val, null, 0);
          saveProgressNow(false);
        } else {
          const area = el.readerScrollArea;
          const maxScroll = area.scrollHeight - area.clientHeight;
          area.scrollTo({ top: maxScroll > 0 ? (val / 100) * maxScroll : 0, behavior: "smooth" });
          scheduleProgressSave();
        }
      });
    }

    // ReadEra-style Tap Center for Immersive Fullscreen & Swipe Chapter Turns (Reflow/EPUB/DOCX)
    const bindReaderGestures = (container) => {
      let startX = 0;
      let startY = 0;
      let startTime = 0;
      let multiTouch = false;

      container.addEventListener(
        "touchstart",
        (e) => {
          if (e.touches.length > 1) {
            multiTouch = true;
            return;
          }
          multiTouch = false;
          startX = e.touches[0].clientX;
          startY = e.touches[0].clientY;
          startTime = Date.now();
        },
        { passive: true }
      );

      container.addEventListener(
        "touchend",
        (e) => {
          if (!state.currentBook || multiTouch || e.changedTouches.length !== 1) return;
          const dx = e.changedTouches[0].clientX - startX;
          const dy = e.changedTouches[0].clientY - startY;
          const dt = Date.now() - startTime;

          // Swipe left/right to turn chapters in paginated EPUB/DOCX/Reflow
          if (
            state.prefs.flowMode === "paginated" &&
            state.pdfViewMode === "reflow" &&
            dt < 500 &&
            Math.abs(dx) > 68 &&
            Math.abs(dx) > Math.abs(dy) * 1.8
          ) {
            const total = state.currentBook.content.chapters.length;
            if (dx < 0 && state.currentChapterIndex < total - 1) {
              jumpToChapter(state.currentChapterIndex + 1);
            } else if (dx > 0 && state.currentChapterIndex > 0) {
              jumpToChapter(state.currentChapterIndex - 1);
            }
            return;
          }

          // Quick center tap toggles immersive fullscreen
          if (dt < 260 && Math.abs(dx) < 12 && Math.abs(dy) < 12) {
            const target = e.target;
            if (target && target.closest("button, a, input, select, .reader-pager, .notice-box, .reader-figure, .reader-img")) return;
            const sel = window.getSelection ? window.getSelection().toString() : "";
            if (sel && sel.trim().length > 0) return;
            if (state.drawerOpen || !el.typographyPopover.classList.contains("hidden")) return;

            const w = window.innerWidth || 1;
            const relX = startX / w;
            if (relX > 0.18 && relX < 0.82) {
              state.immersiveReader = !state.immersiveReader;
              el.readerView.classList.toggle("immersive", state.immersiveReader);
            }
          }
        },
        { passive: true }
      );
    };

    bindReaderGestures(el.readerScrollArea);

    // Offline Read-Aloud (TTS) controls
    if (el.toggleTtsBtn) el.toggleTtsBtn.addEventListener("click", startOrToggleTts);
    if (el.ttsPlayBtn) el.ttsPlayBtn.addEventListener("click", pauseOrResumeTts);
    if (el.ttsPrevBtn) el.ttsPrevBtn.addEventListener("click", () => stepTtsBlock(-1));
    if (el.ttsNextBtn) el.ttsNextBtn.addEventListener("click", () => stepTtsBlock(1));
    if (el.ttsSpeedBtn) el.ttsSpeedBtn.addEventListener("click", cycleTtsSpeed);
    if (el.ttsStopBtn) el.ttsStopBtn.addEventListener("click", stopTts);

    el.toggleSearchBtn.addEventListener("click", () => {
      const hidden = el.bookSearchBar.classList.toggle("hidden");
      if (!hidden) {
        el.bookSearchInput.focus();
      } else {
        if (state.bookSearchTimer) clearTimeout(state.bookSearchTimer);
        runInBookSearch("");
      }
    });
    el.closeSearchBtn.addEventListener("click", () => {
      if (state.bookSearchTimer) clearTimeout(state.bookSearchTimer);
      el.bookSearchBar.classList.add("hidden");
      el.bookSearchInput.value = "";
      runInBookSearch("");
    });
    el.bookSearchInput.addEventListener("input", () => {
      if (state.bookSearchTimer) clearTimeout(state.bookSearchTimer);
      state.bookSearchTimer = setTimeout(() => {
        state.bookSearchTimer = null;
        runInBookSearch(el.bookSearchInput.value);
      }, 140);
    });

    el.addBookmarkBtn.addEventListener("click", addBookmarkAtCurrentPosition);

    el.typographyBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const hidden = el.typographyPopover.classList.toggle("hidden");
      el.typographyBtn.classList.toggle("active", !hidden);
    });
    el.typographyPopover.addEventListener("click", (e) => e.stopPropagation());
    document.addEventListener("click", () => {
      el.typographyPopover.classList.add("hidden");
      el.typographyBtn.classList.remove("active");
    });

    if (el.surfacePresetGrid) {
      el.surfacePresetGrid.querySelectorAll("[data-surface]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const preset = btn.getAttribute("data-surface") || "dark-default";
          const [nextTheme, nextTint] = preset.split("-");
          state.prefs.pageTint = nextTint === "sepia" ? "sepia" : "default";
          savePrefs();
          applyTheme(nextTheme === "light" ? "light" : "dark", true);
          applyPrefs();
        });
      });
    }

    document.querySelectorAll("#typography-popover [data-setting]").forEach((group) => {
      const setting = group.getAttribute("data-setting");
      group.querySelectorAll(".seg-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          const prevFlow = state.prefs.flowMode;
          state.prefs[setting] = btn.getAttribute("data-val");
          savePrefs();
          applyPrefs();
          if (setting === "flowMode" && prevFlow !== state.prefs.flowMode && state.currentBook) {
            renderReaderContent();
            el.readerScrollArea.scrollTop = 0;
          }
        });
      });
    });

    const updateFontSize = (next) => {
      state.prefs.fontSize = Math.min(26, Math.max(14, next));
      savePrefs();
      applyPrefs();
    };
    el.fontSizeRange.addEventListener("input", () => updateFontSize(Number(el.fontSizeRange.value)));
    el.fontDecBtn.addEventListener("click", () => updateFontSize(state.prefs.fontSize - 1));
    el.fontIncBtn.addEventListener("click", () => updateFontSize(state.prefs.fontSize + 1));

    el.lineHeightRange.addEventListener("input", () => {
      state.prefs.lineHeight = Number(el.lineHeightRange.value);
      savePrefs();
      applyPrefs();
    });

    if (el.dimmerRange) {
      el.dimmerRange.addEventListener("input", () => {
        state.prefs.brightness = Math.min(100, Math.max(35, Number(el.dimmerRange.value) || 100));
        applyDimmer();
        savePrefs();
      });
    }

    el.prevChapterBtn.addEventListener("click", () => {
      if (state.currentChapterIndex > 0) jumpToChapter(state.currentChapterIndex - 1);
    });
    el.nextChapterBtn.addEventListener("click", () => {
      if (state.currentBook && state.currentChapterIndex < state.currentBook.content.chapters.length - 1) {
        jumpToChapter(state.currentChapterIndex + 1);
      }
    });

    el.readerScrollArea.addEventListener(
      "scroll",
      () => {
        if (!state.currentBook || state.isRestoringPosition) return;
        if (state.reflowScrollRaf) return;
        state.reflowScrollRaf = requestAnimationFrame(() => {
          state.reflowScrollRaf = 0;
          if (!state.currentBook || state.isRestoringPosition) return;
          syncContinuousActiveChapter();
          const pct = computeOverallPercent(computeCurrentScrollFraction());
          updateFooterAndBar(pct);
          scheduleProgressSave();
        });
      },
      { passive: true }
    );

    // Flush progress whenever app is backgrounded, locked, or unloaded
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") {
        if (state.currentBook) saveProgressNow(true);
        if (state.audioBook) saveAudioProgressNow(true);
      }
    });
    window.addEventListener("pagehide", () => {
      if (state.currentBook) saveProgressNow(true);
      if (state.audioBook) saveAudioProgressNow(true);
    });

    // Keyboard shortcuts
    document.addEventListener("keydown", (e) => {
      const tag = (document.activeElement?.tagName || "").toLowerCase();
      const inInput = tag === "input" || tag === "textarea" || tag === "select";

      if (e.key === "Escape") {
        window.vellumHandleBack();
        return;
      }
      if (inInput) return;

      if (e.key.toLowerCase() === "t") {
        toggleTheme();
        return;
      }
      if (state.currentBook) {
        if (e.key.toLowerCase() === "b") {
          addBookmarkAtCurrentPosition();
        } else if (
          state.pdfViewMode === "original" &&
          hasNativeAndroidPdf() &&
          state.prefs.pdfLayout === "paged"
        ) {
          if (e.key === "ArrowRight" && state.currentChapterIndex < state.pdfPageCount - 1) {
            scrollToPdfPage(state.currentChapterIndex + 1, 0, false);
            scheduleProgressSave();
          } else if (e.key === "ArrowLeft" && state.currentChapterIndex > 0) {
            scrollToPdfPage(state.currentChapterIndex - 1, 0, false);
            scheduleProgressSave();
          }
        } else if (state.prefs.flowMode === "paginated" && state.pdfViewMode === "reflow") {
          const total = state.currentBook.content.chapters.length;
          if (e.key === "ArrowRight" && state.currentChapterIndex < total - 1) {
            jumpToChapter(state.currentChapterIndex + 1);
          } else if (e.key === "ArrowLeft" && state.currentChapterIndex > 0) {
            jumpToChapter(state.currentChapterIndex - 1);
          }
        }
      }
    });
  }

  /* ========================================================================
     Android Lifecycle & Back Button Bridges
     ======================================================================== */

  window.vellumFlushProgress = () => {
    if (state.currentBook) {
      saveProgressNow(true);
    }
    if (state.audioBook) {
      saveAudioProgressNow(true);
    }
  };

  window.vellumOnSharedGoogleDocLink = (url) => {
    if (!url) return;
    if (state.currentBook) {
      switchToLibraryView();
    }
    openGoogleDocsModal(url);
  };

  window.vellumOnExternalBookImported = async () => {
    await fetchLibrary();
    if (state.books.length > 0) {
      showToast(`Imported "${state.books[0].title}"`);
      await openBook(state.books[0].id);
    }
  };

  window.vellumVolumeStep = (dir) => {
    if (!state.currentBook) return;
    const sign = dir >= 0 ? 1 : -1;
    const isOrigPdf = state.currentBook.content.format === "pdf" && state.pdfViewMode === "original";
    if (isOrigPdf && hasNativeAndroidPdf()) {
      if (state.prefs.pdfLayout === "paged") {
        const nextIdx = state.currentChapterIndex + sign;
        if (nextIdx >= 0 && nextIdx < state.pdfPageCount) {
          scrollToPdfPage(nextIdx, 0, false);
          scheduleProgressSave();
        }
        return;
      }
      const step = Math.round(el.nativePdfScroll.clientHeight * 0.85) * sign;
      el.nativePdfScroll.scrollBy({ top: step, behavior: "smooth" });
      return;
    }

    const area = el.readerScrollArea;
    const maxScroll = area.scrollHeight - area.clientHeight;
    if (state.prefs.flowMode === "paginated") {
      const atBottom = area.scrollTop >= maxScroll - 10;
      const atTop = area.scrollTop <= 10;
      const total = state.currentBook.content.chapters.length;
      if (sign > 0 && atBottom && state.currentChapterIndex < total - 1) {
        jumpToChapter(state.currentChapterIndex + 1);
        return;
      }
      if (sign < 0 && atTop && state.currentChapterIndex > 0) {
        jumpToChapter(state.currentChapterIndex - 1);
        return;
      }
    }
    const step = Math.round(area.clientHeight * 0.86) * sign;
    area.scrollBy({ top: step, behavior: "smooth" });
  };

  window.vellumHandleBack = () => {
    if (el.imageLightbox && !el.imageLightbox.classList.contains("hidden")) {
      closeImageLightbox();
      return true;
    }
    if (state.immersiveReader && state.currentBook) {
      state.immersiveReader = false;
      el.readerView.classList.remove("immersive");
      return true;
    }
    if (el.gdocsModal && el.gdocsModal.open) {
      closeGoogleDocsModal();
      return true;
    }
    if (el.addSheet && !el.addSheet.classList.contains("hidden")) {
      closeAddSheet();
      return true;
    }
    if (el.updateNotesModal && !el.updateNotesModal.classList.contains("hidden")) {
      el.updateNotesModal.classList.add("hidden");
      return true;
    }
    if (el.bookmarkNoteModal && !el.bookmarkNoteModal.classList.contains("hidden")) {
      el.bookmarkNoteModal.classList.add("hidden");
      state.editingBookmarkId = null;
      return true;
    }
    if (el.audiobookModal && !el.audiobookModal.classList.contains("hidden")) {
      el.audiobookModal.classList.add("hidden");
      state.audiobookPendingFiles = [];
      return true;
    }
    if (!el.opdsModal.classList.contains("hidden")) {
      el.opdsModal.classList.add("hidden");
      return true;
    }
    if (!el.gotoModal.classList.contains("hidden")) {
      el.gotoModal.classList.add("hidden");
      return true;
    }
    if (!el.editBookModal.classList.contains("hidden")) {
      el.editBookModal.classList.add("hidden");
      return true;
    }
    if (!el.confirmModal.classList.contains("hidden")) {
      el.confirmModal.classList.add("hidden");
      return true;
    }
    if (!el.groupModal.classList.contains("hidden")) {
      el.groupModal.classList.add("hidden");
      return true;
    }
    if (!el.assignGroupsModal.classList.contains("hidden")) {
      el.assignGroupsModal.classList.add("hidden");
      return true;
    }
    if (!el.bookSheet.classList.contains("hidden")) {
      closeBookSheet();
      return true;
    }
    if (!el.optionsSheet.classList.contains("hidden")) {
      closeOptionsSheet();
      return true;
    }
    if (!el.typographyPopover.classList.contains("hidden")) {
      el.typographyPopover.classList.add("hidden");
      el.typographyBtn.classList.remove("active");
      return true;
    }
    if (!el.bookSearchBar.classList.contains("hidden")) {
      el.bookSearchBar.classList.add("hidden");
      runInBookSearch("");
      return true;
    }
    if (state.drawerOpen) {
      toggleDrawer(false);
      return true;
    }
    if (state.currentBook) {
      switchToLibraryView();
      return true;
    }
    if (state.searchOpen) {
      state.searchOpen = false;
      state.searchQuery = "";
      el.librarySearch.value = "";
      el.headerSearchBtn.classList.remove("active");
      el.clearSearchBtn.classList.add("hidden");
      renderView();
      return true;
    }
    if (state.drillShelf) {
      state.drillShelf = null;
      state.filter = "all";
      renderView();
      return true;
    }
    if (state.tab === "discover" && state.discoverSource === "opds" && state.opdsStack.length > 0) {
      state.opdsStack.pop();
      state.discoverLoadedKey = "";
      state.opdsSubsections = [];
      state.discoverItems = [];
      renderDiscoverTab();
      return true;
    }
    if (state.tab !== "library") {
      state.tab = "library";
      state.filter = "all";
      renderView();
      return true;
    }
    return false;
  };

  /* ========================================================================
     Init
     ======================================================================== */

  initTheme();
  applyPrefs();
  applyLayoutUI();
  bindEvents();
  fetchLibrary();
  refreshDriveStatus();
  scheduleDriveAutoSync(1800);
  refreshUpdateStatus();
  setTimeout(() => checkAppUpdate(false), 2600);
})();
