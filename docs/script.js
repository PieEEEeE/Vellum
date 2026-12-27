(() => {
  "use strict";

  /* ========================================================================
     1. Two-State Color Scheme Toggle (Modern Web Guidance compliant)
        - Follows system preference by default (no stored value -> "light dark")
        - Stores literal "light" or "dark" only when overriding system preference
        - Removes stored value when reverting back to system preference
        - Syncs across tabs via storage event
     ======================================================================== */
  const COLOR_SCHEME_KEY = "color-scheme";
  const colorSchemeMeta = document.querySelector('meta[name="color-scheme"]');
  const themeToggleBtn = document.getElementById("theme-toggle-btn");
  const darkMediaQuery = window.matchMedia("(prefers-color-scheme: dark)");

  function getStoredScheme() {
    try {
      const v = localStorage.getItem(COLOR_SCHEME_KEY);
      return v === "light" || v === "dark" ? v : null;
    } catch (_) {
      return null;
    }
  }

  function applyColorScheme(scheme) {
    if (!colorSchemeMeta) return;
    colorSchemeMeta.content = scheme === "light" || scheme === "dark" ? scheme : "light dark";
  }

  if (themeToggleBtn) {
    themeToggleBtn.addEventListener("click", () => {
      const systemScheme = darkMediaQuery.matches ? "dark" : "light";
      const renderedScheme = getStoredScheme() || systemScheme;
      const targetScheme = renderedScheme === "dark" ? "light" : "dark";

      try {
        if (targetScheme === systemScheme) {
          localStorage.removeItem(COLOR_SCHEME_KEY);
          applyColorScheme(null);
        } else {
          localStorage.setItem(COLOR_SCHEME_KEY, targetScheme);
          applyColorScheme(targetScheme);
        }
      } catch (_) {
        applyColorScheme(targetScheme === systemScheme ? null : targetScheme);
      }
    });
  }

  window.addEventListener("storage", (event) => {
    if (event.key === COLOR_SCHEME_KEY) {
      applyColorScheme(event.newValue === "light" || event.newValue === "dark" ? event.newValue : null);
    }
  });

  /* ========================================================================
     2. Demo Screenshots Registry & Native <dialog> Lightbox
     ======================================================================== */
  const DEMOS = [
    {
      src: "assets/demos/demo-library-dark.webp",
      kicker: "Library · Obsidian Dark",
      title: "Glassmorphic Collection Pockets",
      caption: "Organize EPUBs, PDFs, DOCX files, and audiobooks into riveted glassmorphic shelves with instant format filters.",
      alt: "Vellum Obsidian Dark library with glassmorphic collection pockets",
    },
    {
      src: "assets/demos/demo-library-light.webp",
      kicker: "Library · Gallery Paper Light",
      title: "Reading Spotlight & Light Toggle",
      caption: "Switch to Gallery Paper Light right from the header, with a Continue Reading card and accurate remaining reading times.",
      alt: "Vellum Gallery Paper Light Reading tab showing Continue Reading spotlight and active books",
    },
    {
      src: "assets/demos/demo-reader-sepia.webp",
      kicker: "Reader · Warm Sepia",
      title: "Editorial Reading Canvas",
      caption: "Long-session comfort with Newsreader serif typography, warm sepia tint, chapter progress bar, and overall book scrubber.",
      alt: "Vellum Warm Sepia reader displaying Meditations Book IV with dual progress bars",
    },
    {
      src: "assets/demos/demo-reader-controls.webp",
      kicker: "Reader · Customization",
      title: "Typography & Night Brightness Dimmer",
      caption: "Adjust Serif, Sans, or Mono typefaces, text scale, line spacing, alignment, column width, four paper tints, and night dimming.",
      alt: "Vellum reader typography popover with surface presets and night brightness dimmer",
    },
    {
      src: "assets/demos/demo-audiobook.webp",
      kicker: "Audio · MediaSession",
      title: "Chaptered Audiobook Player",
      caption: "Supports .m4b chapters and multi-track folders with −15s/+30s skip, playback speed, sleep timer, and lock-screen controls.",
      alt: "Vellum full-screen audiobook player for The Odyssey",
    },
    {
      src: "assets/demos/demo-discover.webp",
      kicker: "Discover · Public Domain",
      title: "Free Classics & Custom OPDS",
      caption: "Browse Project Gutenberg, Standard Ebooks, Open Library, LibriVox, or custom Calibre OPDS catalogs with 1-tap offline import.",
      alt: "Vellum Discover tab browsing Project Gutenberg classics",
    },
    {
      src: "assets/demos/demo-sync-profile.webp",
      kicker: "Sync · Google Drive",
      title: "Private Two-Way Google Drive Sync",
      caption: "Keep progress, bookmarks, groups, and optional e-book or audiobook files synced privately in your own Vellum Sync folder.",
      alt: "Vellum Profile screen showing reading stats and connected Google Drive Sync controls",
    },
  ];

  const lightbox = document.getElementById("demo-lightbox");
  const lightboxImg = document.getElementById("lightbox-img");
  const lightboxKicker = document.getElementById("lightbox-kicker");
  const lightboxTitle = document.getElementById("lightbox-title");
  const lightboxCaption = document.getElementById("lightbox-caption");
  const lightboxPrev = document.getElementById("lightbox-prev-btn");
  const lightboxNext = document.getElementById("lightbox-next-btn");

  let activeIndex = 0;

  function renderLightbox(index) {
    activeIndex = (index + DEMOS.length) % DEMOS.length;
    const item = DEMOS[activeIndex];
    if (!item) return;
    if (lightboxImg) {
      lightboxImg.src = item.src;
      lightboxImg.alt = item.alt;
    }
    if (lightboxKicker) {
      lightboxKicker.textContent = `${item.kicker} · ${activeIndex + 1} / ${DEMOS.length}`;
    }
    if (lightboxTitle) {
      lightboxTitle.textContent = item.title;
    }
    if (lightboxCaption) {
      lightboxCaption.textContent = item.caption;
    }
  }

  function openLightbox(index) {
    if (!lightbox) return;
    renderLightbox(index);
    if (!lightbox.open) {
      lightbox.showModal();
    }
  }

  document.addEventListener("click", (event) => {
    const trigger = event.target.closest("[data-lightbox-index]");
    if (!trigger) return;
    const idx = Number.parseInt(trigger.getAttribute("data-lightbox-index") || "0", 10);
    if (!Number.isNaN(idx)) {
      openLightbox(idx);
    }
  });

  if (lightboxPrev) {
    lightboxPrev.addEventListener("click", () => renderLightbox(activeIndex - 1));
  }
  if (lightboxNext) {
    lightboxNext.addEventListener("click", () => renderLightbox(activeIndex + 1));
  }

  if (lightbox) {
    lightbox.addEventListener("keydown", (event) => {
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        renderLightbox(activeIndex - 1);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        renderLightbox(activeIndex + 1);
      }
    });

    lightbox.addEventListener("close", () => {
      lightbox.returnValue = "";
    });

    // Mandatory fallback for browsers without native <dialog closedby="any"> support (e.g. Safari)
    if (!("closedBy" in HTMLDialogElement.prototype)) {
      const isOutside = (e, dialog) => {
        const rect = dialog.getBoundingClientRect();
        return e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom;
      };
      let pressedOutside = false;
      lightbox.addEventListener("pointerdown", (e) => {
        pressedOutside = isOutside(e, lightbox);
      });
      lightbox.addEventListener("pointerup", (e) => {
        if (pressedOutside && isOutside(e, lightbox)) {
          lightbox.close();
        }
        pressedOutside = false;
      });
    }
  }

  /* ========================================================================
     3. Interactive Hero Screen Switcher
     ======================================================================== */
  const heroPrimaryImg = document.getElementById("hero-primary-img");
  const heroCompanionImg = document.getElementById("hero-companion-img");
  const heroPhoneTrigger = document.getElementById("hero-phone-trigger");
  const heroCaption = document.getElementById("hero-screen-caption");
  const heroSwitcherBtns = document.querySelectorAll(".switcher-btn");

  heroSwitcherBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      heroSwitcherBtns.forEach((b) => b.setAttribute("aria-pressed", String(b === btn)));
      const src = btn.getAttribute("data-hero-src");
      const companion = btn.getAttribute("data-hero-companion");
      const idx = btn.getAttribute("data-hero-index");
      const caption = btn.getAttribute("data-hero-caption");
      const alt = btn.getAttribute("data-hero-alt");

      if (heroPrimaryImg && src) {
        heroPrimaryImg.src = src;
        if (alt) heroPrimaryImg.alt = alt;
      }
      if (heroCompanionImg && companion) {
        heroCompanionImg.src = companion;
      }
      if (heroPhoneTrigger && idx !== null) {
        heroPhoneTrigger.setAttribute("data-lightbox-index", idx);
      }
      if (heroCaption && caption) {
        heroCaption.textContent = caption;
      }
    });
  });

  /* ========================================================================
     4. Demo Pictures Gallery Filter
     ======================================================================== */
  const filterBtns = document.querySelectorAll("[data-gallery-filter]");
  const galleryItems = document.querySelectorAll("#demo-gallery-grid .gallery-item");

  filterBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const selected = btn.getAttribute("data-gallery-filter");
      filterBtns.forEach((b) => b.setAttribute("aria-pressed", String(b === btn)));
      galleryItems.forEach((item) => {
        const cat = item.getAttribute("data-category");
        item.hidden = selected !== "all" && cat !== selected;
      });
    });
  });

  /* ========================================================================
     5. IntersectionObserver Scroll-Reveal Fallback
        Only runs when CSS scroll-driven view() animations are unavailable
        and user has no reduced-motion preference.
     ======================================================================== */
  const supportsViewTimeline =
    typeof CSS !== "undefined" &&
    typeof CSS.supports === "function" &&
    CSS.supports("(animation-timeline: view()) and (animation-range: entry)");

  if (!supportsViewTimeline && window.matchMedia("(prefers-reduced-motion: no-preference)").matches) {
    const revealEls = document.querySelectorAll(".reveal-on-scroll");
    if ("IntersectionObserver" in window && revealEls.length > 0) {
      const observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (entry.isIntersecting) {
              entry.target.classList.add("reveal-fallback-visible");
              observer.unobserve(entry.target);
            }
          }
        },
        { threshold: 0.12, rootMargin: "0px 0px -40px 0px" }
      );

      revealEls.forEach((el) => {
        el.classList.add("reveal-fallback-pending");
        observer.observe(el);
      });
    }
  }

  /* ========================================================================
     6. Progressive Enhancement: Hydrate Latest GitHub Release Metadata
        Falls back gracefully to static v1.7.2 links if offline or rate-limited.
     ======================================================================== */
  fetch("https://api.github.com/repos/PieEEEeE/Vellum/releases/latest", {
    headers: { Accept: "application/vnd.github+json" },
  })
    .then((res) => (res.ok ? res.json() : null))
    .then((release) => {
      if (!release || !release.tag_name) return;
      const version = release.tag_name;
      const apkAsset = Array.isArray(release.assets)
        ? release.assets.find((a) => typeof a.name === "string" && a.name.toLowerCase().endsWith(".apk"))
        : null;

      document.querySelectorAll("[data-release-version]").forEach((el) => {
        el.textContent = version;
      });

      if (apkAsset && apkAsset.browser_download_url) {
        document.querySelectorAll("[data-release-apk]").forEach((a) => {
          a.setAttribute("href", apkAsset.browser_download_url);
        });
        const metaNote = document.getElementById("release-meta-note");
        if (metaNote && typeof apkAsset.size === "number" && apkAsset.size > 0) {
          const mb = (apkAsset.size / (1024 * 1024)).toFixed(1);
          metaNote.textContent = `Signed Android APK (arm64-v8a & x86_64) · ${mb} MB · Free & Open Source`;
        }
      }

      if (release.html_url) {
        document.querySelectorAll("[data-release-page]").forEach((a) => {
          a.setAttribute("href", release.html_url);
        });
      }
    })
    .catch(() => {
      // Static fallback links remain active
    });
})();
