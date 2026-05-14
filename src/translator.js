const OTD_TRANSLATOR_BEARER = "Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA";

const OTD_TRANSLATION_CACHE = new Map();
const OTD_INFLIGHT_REQUESTS = new Map();
const OTD_SHOW_ORIGINAL_SET = new Set();

// ISO 639-1 / BCP 47 subtag -> English language name, used by the
// "Translated from <language>" label. Unknown codes fall back to the
// upper-cased code itself (e.g. "vi" -> "VI") via getLanguageName().
const OTD_LANG_NAME_EN = {
    en: "English",
    zh: "Chinese",
    "zh-cn": "Chinese (Simplified)",
    "zh-tw": "Chinese (Traditional)",
    ko: "Korean",
    ja: "Japanese",
    fr: "French",
    de: "German",
    es: "Spanish",
    pt: "Portuguese",
    ru: "Russian",
    it: "Italian",
    ar: "Arabic",
    th: "Thai",
    vi: "Vietnamese",
    id: "Indonesian",
    tr: "Turkish",
    pl: "Polish",
    nl: "Dutch",
    hi: "Hindi",
    he: "Hebrew",
    uk: "Ukrainian",
    cs: "Czech",
    sv: "Swedish",
    da: "Danish",
    fi: "Finnish",
    no: "Norwegian",
    ro: "Romanian",
    hu: "Hungarian",
    el: "Greek",
    bg: "Bulgarian",
    fa: "Persian",
    ms: "Malay",
    tl: "Tagalog",
    bn: "Bengali",
    ta: "Tamil",
    ur: "Urdu",
    ca: "Catalan",
    hr: "Croatian",
    sr: "Serbian",
    sk: "Slovak",
    sl: "Slovenian",
    et: "Estonian",
    lt: "Lithuanian",
    lv: "Latvian",
};

function getLanguageName(code) {
    if (!code || typeof code !== "string") return "?";
    const lower = code.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(OTD_LANG_NAME_EN, lower)) {
        return OTD_LANG_NAME_EN[lower];
    }
    return code.toUpperCase();
}

function isAutoTranslateEnabled() {
    return localStorage.getItem("OTDautoTranslate") !== "0";
}

function getDestinationLanguage() {
    return (navigator.language || "en").split("-")[0];
}

function extractTweetMetadata(tweetEl) {
    if (!tweetEl || tweetEl.nodeType !== 1) return null;

    // Quoted tweets carry their own data-tweet-id and are translated
    // independently from the outer tweet, matching X.com behavior.
    // processTweetCandidate() handles the quoted-tweet scan separately.

    let tweetId =
        tweetEl.getAttribute("data-tweet-id") ||
        (tweetEl.dataset && tweetEl.dataset.tweetId) ||
        null;
    if (!tweetId && typeof tweetEl.querySelector === "function") {
        const idHost = tweetEl.querySelector("[data-tweet-id]");
        if (idHost) {
            tweetId = idHost.getAttribute("data-tweet-id") || null;
        }
    }
    if (!tweetId) return null;

    // Path A: read the source language from DOM attributes.
    // `data-otd-source-lang` is set by Path B on success (fast path on re-render).
    // `data-source-language` / `lang` may be set by the old TD bundle or by X.
    let sourceLang =
        tweetEl.getAttribute("data-otd-source-lang") ||
        tweetEl.getAttribute("data-source-language") ||
        tweetEl.getAttribute("lang") ||
        null;
    if (!sourceLang && typeof tweetEl.querySelector === "function") {
        const langHost = tweetEl.querySelector(
            "[data-otd-source-lang], [data-source-language], .tweet-text[lang], .js-tweet-text[lang], .js-quoted-tweet-text[lang], [lang]"
        );
        if (langHost) {
            sourceLang =
                langHost.getAttribute("data-otd-source-lang") ||
                langHost.getAttribute("data-source-language") ||
                langHost.getAttribute("lang") ||
                null;
        }
    }

    return { tweetId, sourceLang: sourceLang || null };
}

// Path B: when Path A could not determine the source language, call the
// X-native strato translateTweet endpoint. It returns `sourceLanguage`
// alongside the translation, so a single request resolves the language.
// Same URL / auth shape as requestTranslation() below. Returns null on
// any non-OK response or network failure.
async function fetchSourceLanguage(tweetId) {
    if (!tweetId) return null;
    const inflightKey = `lang:${tweetId}`;
    if (OTD_INFLIGHT_REQUESTS.has(inflightKey)) {
        return OTD_INFLIGHT_REQUESTS.get(inflightKey);
    }
    const destLang = getDestinationLanguage();
    const url = `https://${location.hostname}/i/api/1.1/strato/column/None/tweetId=${encodeURIComponent(tweetId)},destinationLanguage=None,translationSource=Some(Google),feature=None,timeout=None,onlyCached=None/translation/service/translateTweet`;

    // X-native strato requires cookie auth + Bearer + x-csrf-token.
    let csrfToken = "";
    try {
        const match = document.cookie.match(/(?:^|;\s*)ct0=([^;]+)/);
        if (match) csrfToken = match[1];
    } catch (_) {
        // document.cookie access can fail in some origins; ignore silently.
    }

    const headers = {
        "Authorization": OTD_TRANSLATOR_BEARER,
        "Content-Type": "application/json",
        "X-Twitter-Active-User": "yes",
        "X-Twitter-Client-Language": destLang,
    };
    if (csrfToken) {
        headers["x-csrf-token"] = csrfToken;
    }

    const promise = (async () => {
        try {
            const response = await fetch(url, {
                method: "GET",
                credentials: "include",
                headers,
            });
            if (!response.ok) {
                return null;
            }
            const json = await response.json();
            // Response shape: { translation, sourceLanguage, ... }.
            // Also probe `legacy.lang` defensively in case the endpoint shape shifts.
            const lang =
                (json && typeof json.sourceLanguage === "string" && json.sourceLanguage) ||
                (json && json.legacy && typeof json.legacy.lang === "string" && json.legacy.lang) ||
                null;
            return lang || null;
        } catch (err) {
            console.warn("[OTD translator] fetchSourceLanguage failed", err);
            return null;
        } finally {
            OTD_INFLIGHT_REQUESTS.delete(inflightKey);
        }
    })();

    OTD_INFLIGHT_REQUESTS.set(inflightKey, promise);
    return promise;
}

// True only when the source language is known and differs from the destination.
// Unknown source language is treated as not translatable.
function shouldTranslate(metadata, destLang) {
    if (!metadata || !destLang) return false;
    const src = (metadata.sourceLang || "").toLowerCase();
    const dst = String(destLang).toLowerCase();
    if (!src) return false;
    return src !== dst;
}

// Prevents observing the same tweet element twice. WeakSet so GC'd
// elements drop out automatically.
const OTD_VIEWPORT_OBSERVED = new WeakSet();

// Observe a tweet element and fire `callback` once it enters the viewport.
// The element is unobserved on first intersection; cache lookups handle
// re-renders so we don't need continuous observation.
function observeViewport(tweetEl, callback) {
    if (!tweetEl || typeof callback !== "function") return;
    if (OTD_VIEWPORT_OBSERVED.has(tweetEl)) return;
    OTD_VIEWPORT_OBSERVED.add(tweetEl);

    const observer = new IntersectionObserver((entries) => {
        for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            try {
                observer.unobserve(entry.target);
            } catch (_) {
                // non-fatal
            }
            try {
                callback(entry.target);
            } catch (err) {
                console.warn("[OTD translator] viewport callback error", err);
            }
        }
    }, { threshold: 0.1 });

    try {
        observer.observe(tweetEl);
    } catch (err) {
        console.warn("[OTD translator] observeViewport failed", err);
    }
}

// Viewport-entry entry point. Calls requestTranslation() (cache + fetch),
// applies the result, and if the user had previously chosen "show original"
// for this tweet id, restores that state immediately after applying.
// This makes the show-original choice survive column re-renders.
async function onTweetVisible(tweetEl, metadata, destLang) {
    if (!tweetEl || !metadata || !destLang) return;
    try {
        const result = await requestTranslation(metadata.tweetId, destLang);
        if (!result) return;
        applyTranslation(tweetEl, result);
        if (OTD_SHOW_ORIGINAL_SET.has(metadata.tweetId)) {
            toggleOriginalDisplay(tweetEl);
        }
    } catch (err) {
        // requestTranslation catches internally and returns null, so this is unexpected.
        console.warn("[OTD translator] onTweetVisible error", err);
    }
}

// Replace tweet body with the translation and insert the toggle UI.
// - Idempotent: re-calls for the same element return early.
// - XSS-safe: only createElement / textContent / appendChild, never innerHTML.
// - Original text is stashed on the tweet element as `data-otd-original-text`
//   so toggleOriginalDisplay() can restore it without re-fetching.
function applyTranslation(tweetEl, cacheEntry) {
    if (!tweetEl || tweetEl.nodeType !== 1) return;
    if (!cacheEntry || !cacheEntry.translatedText) return;

    if (tweetEl.getAttribute("data-otd-translation-state")) return;

    const textEl =
        (typeof tweetEl.querySelector === "function" &&
            tweetEl.querySelector(".tweet-text, .js-tweet-text, .js-quoted-tweet-text, [data-tweet-text]")) ||
        null;
    if (!textEl) return;

    const originalText = textEl.textContent;
    try {
        tweetEl.setAttribute("data-otd-original-text", originalText);
    } catch (_) {
        // non-fatal
    }

    textEl.textContent = cacheEntry.translatedText;

    const toggle = document.createElement("div");
    toggle.className = "otd-translation-toggle";

    const sourceLangLabel = getLanguageName(cacheEntry.sourceLanguage);
    const labelSpan = document.createElement("span");
    labelSpan.className = "otd-translation-label";
    labelSpan.textContent = `Translated from ${sourceLangLabel}`;

    const linkEl = document.createElement("a");
    linkEl.className = "otd-show-original-link";
    linkEl.href = "#";
    linkEl.textContent = "Show original";
    linkEl.addEventListener("click", (event) => {
        event.preventDefault();
        toggleOriginalDisplay(tweetEl);
    });

    toggle.appendChild(labelSpan);
    toggle.appendChild(document.createTextNode(" "));
    toggle.appendChild(linkEl);

    try {
        if (textEl.parentNode) {
            textEl.parentNode.insertBefore(toggle, textEl);
        }
    } catch (err) {
        console.warn("[OTD translator] applyTranslation insertBefore failed", err);
        return;
    }

    try {
        tweetEl.setAttribute("data-otd-translation-state", "translated");
    } catch (_) {
        // non-fatal
    }
}

// Toggle entry point for the Show original / Show translation link.
// "translated" <-> "original" state is stored on `data-otd-translation-state`.
// When switching to "original", the tweet id is added to OTD_SHOW_ORIGINAL_SET
// so the choice survives re-renders (see onTweetVisible).
function toggleOriginalDisplay(tweetEl) {
    if (!tweetEl || tweetEl.nodeType !== 1) return;

    let tweetId =
        tweetEl.getAttribute("data-tweet-id") ||
        (tweetEl.dataset && tweetEl.dataset.tweetId) ||
        null;
    if (!tweetId && typeof tweetEl.querySelector === "function") {
        const idHost = tweetEl.querySelector("[data-tweet-id]");
        if (idHost) tweetId = idHost.getAttribute("data-tweet-id") || null;
    }
    if (!tweetId) return;

    const currentState = tweetEl.getAttribute("data-otd-translation-state");
    if (currentState !== "translated" && currentState !== "original") return;

    const textEl =
        typeof tweetEl.querySelector === "function"
            ? tweetEl.querySelector(".tweet-text, .js-tweet-text, .js-quoted-tweet-text, [data-tweet-text]")
            : null;
    const linkEl =
        typeof tweetEl.querySelector === "function"
            ? tweetEl.querySelector(".otd-show-original-link")
            : null;
    if (!textEl || !linkEl) return;

    if (currentState === "translated") {
        const originalText = tweetEl.getAttribute("data-otd-original-text") || "";
        textEl.textContent = originalText;
        linkEl.textContent = "Show translation";
        try {
            tweetEl.setAttribute("data-otd-translation-state", "original");
        } catch (_) {
            // non-fatal
        }
        OTD_SHOW_ORIGINAL_SET.add(tweetId);
        return;
    }

    // "original" -> "translated". Re-read translated text from cache.
    const destLang = getDestinationLanguage();
    const cacheKey = `${tweetId}::${destLang}`;
    const cacheEntry = OTD_TRANSLATION_CACHE.get(cacheKey);
    const translatedText = (cacheEntry && cacheEntry.translatedText) || "";
    // If the cache entry is gone, still flip the state back so subsequent
    // clicks keep working; only the body text is left as-is.
    if (translatedText) {
        textEl.textContent = translatedText;
    }
    linkEl.textContent = "Show original";
    try {
        tweetEl.setAttribute("data-otd-translation-state", "translated");
    } catch (_) {
        // non-fatal
    }
    OTD_SHOW_ORIGINAL_SET.delete(tweetId);
}

// Fetch the translation, with cache + inflight dedup.
// - Cache key: `${tweetId}::${destLang}`.
// - On cache hit, returns the cached entry without hitting the network.
// - On inflight hit, returns the same Promise so bursty intersection
//   callbacks coalesce into one fetch.
// - On any failure (non-OK, fetch reject, empty translation), logs a single
//   warning and returns null; the cache is not poisoned, so the next viewport
//   entry retries.
async function requestTranslation(tweetId, destLang) {
    if (!tweetId || !destLang) return null;
    const cacheKey = `${tweetId}::${destLang}`;

    if (OTD_TRANSLATION_CACHE.has(cacheKey)) {
        return OTD_TRANSLATION_CACHE.get(cacheKey);
    }

    if (OTD_INFLIGHT_REQUESTS.has(cacheKey)) {
        return OTD_INFLIGHT_REQUESTS.get(cacheKey);
    }

    const url = `https://${location.hostname}/i/api/1.1/strato/column/None/tweetId=${encodeURIComponent(tweetId)},destinationLanguage=None,translationSource=Some(Google),feature=None,timeout=None,onlyCached=None/translation/service/translateTweet`;

    let csrfToken = "";
    try {
        const match = document.cookie.match(/(?:^|;\s*)ct0=([^;]+)/);
        if (match) csrfToken = match[1];
    } catch (_) {
        // non-fatal
    }

    const headers = {
        "Authorization": OTD_TRANSLATOR_BEARER,
        "Content-Type": "application/json",
        "X-Twitter-Active-User": "yes",
        "X-Twitter-Client-Language": destLang,
    };
    if (csrfToken) {
        headers["x-csrf-token"] = csrfToken;
    }

    const promise = (async () => {
        try {
            const response = await fetch(url, {
                method: "GET",
                credentials: "include",
                headers,
            });
            if (!response.ok) {
                console.warn("[OTD translator] requestTranslation non-OK", tweetId, response.status);
                return null;
            }
            const json = await response.json();
            // Response shape: { translation, sourceLanguage, entities? }.
            const translatedText =
                (json && typeof json.translation === "string" && json.translation) || null;
            const sourceLanguage =
                (json && typeof json.sourceLanguage === "string" && json.sourceLanguage) || null;
            if (!translatedText) {
                console.warn("[OTD translator] requestTranslation empty translation", tweetId);
                return null;
            }
            const entry = { translatedText, sourceLanguage };
            OTD_TRANSLATION_CACHE.set(cacheKey, entry);
            return entry;
        } catch (err) {
            console.warn("[OTD translator] requestTranslation failed", tweetId, err);
            return null;
        } finally {
            OTD_INFLIGHT_REQUESTS.delete(cacheKey);
        }
    })();

    OTD_INFLIGHT_REQUESTS.set(cacheKey, promise);
    return promise;
}

// Pipeline: extract metadata -> (Path B fetch if needed) -> shouldTranslate
// -> observeViewport. Wrapped in try/catch so any single tweet's failure
// can't break the MutationObserver loop in observeTimelineRoot.
async function processTweetCandidate(node, options) {
    const skipQuotedScan = options && options.skipQuotedScan === true;
    try {
        const metadata = extractTweetMetadata(node);
        if (metadata) {
            if (!metadata.sourceLang) {
                const fetched = await fetchSourceLanguage(metadata.tweetId);
                if (fetched) {
                    try {
                        node.setAttribute("data-otd-source-lang", fetched);
                    } catch (_) {
                        // non-fatal
                    }
                    metadata.sourceLang = fetched;
                }
            }

            if (metadata.sourceLang) {
                const destLang = getDestinationLanguage();
                if (shouldTranslate(metadata, destLang)) {
                    observeViewport(node, (tweetEl) => onTweetVisible(tweetEl, metadata, destLang));
                }
            }
        }

        // Quoted tweets carry their own data-tweet-id and are translated
        // independently. `skipQuotedScan` caps recursion to one level.
        if (!skipQuotedScan && typeof node.querySelectorAll === "function") {
            const quotedTweets = node.querySelectorAll(".quoted-tweet");
            for (const quoted of quotedTweets) {
                Promise.resolve(processTweetCandidate(quoted, { skipQuotedScan: true })).catch((err) => {
                    console.warn("[OTD translator] quoted tweet processing error", err);
                });
            }
        }
    } catch (err) {
        console.warn("[OTD translator] processTweetCandidate error", err);
    }
}

function observeTimelineRoot() {
    const observer = new MutationObserver((mutations) => {
        try {
            for (const mutation of mutations) {
                for (const node of mutation.addedNodes) {
                    if (node.nodeType !== 1) continue;
                    const isTweetEl =
                        (typeof node.matches === "function" &&
                            (node.matches("article.js-stream-item") ||
                                node.matches("article.stream-item"))) ||
                        (typeof node.querySelector === "function" &&
                            node.querySelector("article.js-stream-item, article.stream-item"));
                    if (isTweetEl) {
                        // processTweetCandidate is async; MutationObserver cb cannot await.
                        Promise.resolve(processTweetCandidate(node)).catch((err) => {
                            console.warn("[OTD translator] processTweetCandidate error", err);
                        });
                    }
                }
            }
        } catch (err) {
            console.warn("[OTD translator] mutation error", err);
        }
    });
    observer.observe(document.body, { childList: true, subtree: true });
}

function init() {
    console.log("[OTD translator] loaded");
    if (!isAutoTranslateEnabled()) {
        console.log("[OTD translator] disabled by OTDautoTranslate");
        return;
    }

    observeTimelineRoot();

    // Initial scan picks up tweets already in the DOM (MutationObserver only
    // fires for additions made after observe() is called).
    try {
        const existing = document.querySelectorAll(
            "article.js-stream-item, article.stream-item"
        );
        for (const node of existing) {
            Promise.resolve(processTweetCandidate(node)).catch((err) => {
                console.warn("[OTD translator] initial scan error", err);
            });
        }
        console.log("[OTD translator] initial scan", existing.length, "candidates");
    } catch (err) {
        console.warn("[OTD translator] initial scan failed", err);
    }
}

// This script is registered in manifest.json's content_scripts[1] with
// run_at: "document_start" + world: "MAIN", which means top-level code runs
// before document.body exists. observeTimelineRoot() would then throw
// "TypeError: parameter 1 is not of type 'Node'" on observer.observe(document.body).
// bootstrap() defers init() until document.body is available, handling three cases:
//   1. document.body already exists -> init() immediately.
//   2. readyState === "loading" -> wait for DOMContentLoaded once.
//   3. readyState is interactive/complete but document.body still null
//      (edge case at document_start) -> MutationObserver on documentElement
//      until body appears.
function bootstrap() {
    if (document.body) {
        init();
        return;
    }
    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", () => {
            if (document.body) {
                init();
            } else {
                console.warn("[OTD translator] document.body still missing after DOMContentLoaded");
            }
        }, { once: true });
        return;
    }
    const wait = new MutationObserver(() => {
        if (document.body) {
            wait.disconnect();
            init();
        }
    });
    wait.observe(document.documentElement, { childList: true });
}

bootstrap();
