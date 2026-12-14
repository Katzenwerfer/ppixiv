// ==UserScript==
// @name        ppixiv - Translation Fixes
// @author      Katzenwerfer
// @namespace   katzenwerfer-ppixiv
// @version     1.0.2
// @description Companion fix for upstream ppixiv: fixes Cotrans image translation API compatibility, WebSocket polling fallback, caching/download bugs, and translation settings UI.
// @match       https://www.pixiv.net/*
// @run-at      document-start
// @grant       none
// ==/UserScript==

(() => {
    if(window.top !== window.self)
        return;

    // Capture native timers before ppixiv's AppStartup blocks window.setTimeout/setInterval
    // and prefer window.realSetTimeout/realSetInterval when available.
    const nativeSetTimeout = window.realSetTimeout || window.setTimeout;
    const nativeClearTimeout = window.realClearTimeout || window.clearTimeout;
    const nativeSetInterval = window.realSetInterval || window.setInterval;
    const nativeClearInterval = window.realClearInterval || window.clearInterval;
    const safeSetTimeout = (fn, ms) => (window.realSetTimeout || nativeSetTimeout).call(window, fn, ms);
    const safeClearTimeout = (id) => (window.realClearTimeout || nativeClearTimeout).call(window, id);
    const safeSetInterval = (fn, ms) => (window.realSetInterval || nativeSetInterval).call(window, fn, ms);
    const safeClearInterval = (id) => (window.realClearInterval || nativeClearInterval).call(window, id);

    const MaxParallelTranslationRequests = 3;
    const StatusTimeoutMs = 10 * 60 * 1000;
    const SocketIdleTimeoutMs = 15 * 1000;
    const PollIntervalMs = 2 * 1000;
    const MaxPollFailures = 5;
    const BlankPngUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVQI12NgYAAAAAMAASDVlMcAAAAASUVORK5CYII=";

    const SupportedLanguages = new Set([
        "CHS", "CHT", "CSY", "NLD", "ENG", "FRA", "DEU", "HUN", "ITA", "JPN",
        "KOR", "PLK", "PTB", "ROM", "RUS", "ESP", "TRK", "UKR", "VIN",
    ]);
    const SupportedSizes = new Set(["S", "M", "L", "X"]);
    const SupportedTranslators = new Set(["offline", "deepl", "none"]);
    const SupportedDirections = new Set(["default", "auto", "h", "v"]);
    const SupportedDetectors = new Set(["default", "ctd"]);

    const DeprecatedEngineLabels = new Set(["GPT3.5", "Google", "Youdao", "Baidu", "Papago"]);
    const UnsupportedLanguageLabels = new Set(["Arabic", "Serbian", "Croatian"]);
    const DirectionLabels = {
        default: "Follow language",
        auto: "Follow image",
        h: "All horizontal",
        v: "All vertical",
    };

    const CotransErrorMessages = {
        "error-provider-quota": "Translation provider quota exhausted. Switch to GPT-6-luna in translation settings or retry later.",
        "error-provider-auth": "Translation provider authentication failed. Try switching translation engine.",
        "error-provider-config": "Translation provider is misconfigured. Try switching translation engine.",
        "error-worker": "Translation worker error. Please retry.",
        "error-lang": "The selected language is not supported by this translator.",
        "error-translating": "Translation service returned no text.",
        "error-download": "Translation server failed to download the image.",
        "error-upload": "Translation server failed to upload the result.",
        "queue-full": "Translation queue is full. Please retry later.",
        "file-too-large": "Image is too large to translate.",
        "resize-crash": "Translation server could not process this image.",
        "not_found": "Translation task expired or was not found. Please retry.",
    };

    class TranslationError extends Error {}

    // --- Self-contained helpers (upstream `helpers` is module-scoped) ---

    const mediaIdCache = new Map();

    function splitId(id)
    {
        if(id == null)
            return {};
        let parts = String(id).split(":");
        let type = parts.length < 2 ? "illust" : parts[0];
        let actualId = parts.length < 2 ? String(id) : parts.slice(1).join(":");
        return { type, id: actualId };
    }

    function parseMediaId(mediaId)
    {
        let cached = mediaIdCache.get(mediaId);
        if(cached != null)
            return { type: cached.type, id: cached.id, page: cached.page };

        let { type, id } = splitId(mediaId);
        let result;
        if(type !== "illust" || String(mediaId).indexOf("-") === -1)
        {
            result = { type, id, page: 0 };
        }
        else
        {
            let parts = id.split("-");
            result = { type, id: parts[0], page: parseInt(parts[1], 10) || 0 };
        }
        mediaIdCache.set(mediaId, result);
        return { type: result.type, id: result.id, page: result.page };
    }

    function encodeMediaId({ type, id, page=null }={})
    {
        if(type === "illust")
        {
            if(page == null)
                page = 0;
            id += "-" + page;
        }
        return type + ":" + id;
    }

    function getMediaIdForPage(mediaId, page=0)
    {
        if(mediaId == null)
            return null;
        let parsed = parseMediaId(mediaId);
        parsed.page = page;
        return encodeMediaId(parsed);
    }

    function getMediaIdFirstPage(mediaId)
    {
        return getMediaIdForPage(mediaId, 0);
    }

    function toIllustIdAndPage(mediaId)
    {
        let { type, id, page } = parseMediaId(mediaId);
        if(type !== "illust")
            return [mediaId, 0];
        return [id, page];
    }

    function adjustImageUrlHostname(url)
    {
        let parsed = new URL(url);
        if(parsed.hostname !== "i.pximg.net")
            return parsed;
        parsed.hostname = "i.pximg.net";
        return parsed;
    }

    function sleep(ms)
    {
        return new Promise((resolve) => safeSetTimeout(resolve, ms));
    }

    function preloadImages(urls)
    {
        for(let url of urls)
        {
            let img = document.createElement("img");
            img.src = url;
        }
    }

    function waitForImageLoad(img)
    {
        return new Promise((resolve) => {
            if(img.complete)
            {
                resolve(img.naturalWidth > 0 ? null : "failed");
                return;
            }
            let cleanup = () => {
                img.removeEventListener("load", onload);
                img.removeEventListener("error", onerror);
            };
            let onload = () => {
                cleanup();
                resolve(null);
            };
            let onerror = () => {
                cleanup();
                resolve("failed");
            };
            img.addEventListener("load", onload);
            img.addEventListener("error", onerror);
        });
    }

    function canvasToBlob(canvas, { type="image/jpeg", quality=0.75 }={})
    {
        return new Promise((resolve) => {
            canvas.toBlob((blob) => resolve(blob), type, quality);
        });
    }

    function setLoadingIndicator(show)
    {
        let dataset = document.documentElement?.dataset;
        if(!dataset)
            return;
        if(show)
            dataset.loadingTranslation = "true";
        else
            delete dataset.loadingTranslation;
    }

    // --- Cotrans API helpers ---

    function normalizeTranslationSettings(settings={})
    {
        let size = settings.size === "XL" ? "X" : settings.size;
        if(!SupportedSizes.has(size))
            size = "M";

        let translator = SupportedTranslators.has(settings.translator) ? settings.translator : "offline";
        let target_language = SupportedLanguages.has(settings.target_language) ? settings.target_language : "ENG";
        let direction = SupportedDirections.has(settings.direction) ? settings.direction : "default";
        let detector = SupportedDetectors.has(settings.detector) ? settings.detector : "default";

        return {
            size,
            translator,
            target_language,
            direction,
            detector,
            forceLowRes: Boolean(settings.forceLowRes),
        };
    }

    function normalizeSettingValue(settingName, value)
    {
        if(settingName === "translation_size")
        {
            if(value === "XL")
                return "X";
            return SupportedSizes.has(value) ? value : "M";
        }
        if(settingName === "translation_translator")
            return SupportedTranslators.has(value) ? value : "offline";
        if(settingName === "translation_language")
            return SupportedLanguages.has(value) ? value : "ENG";
        if(settingName === "translation_direction")
            return SupportedDirections.has(value) ? value : "default";
        return value;
    }

    function isErrorStatus(status)
    {
        return typeof status === "string" && (status === "error" || status.startsWith("error-"));
    }

    function formatCotransError(code, errorId=null)
    {
        if(typeof code === "string" && Object.prototype.hasOwnProperty.call(CotransErrorMessages, code))
            return CotransErrorMessages[code];

        let message = typeof code === "string" && code.length > 0 ? code : "Translation error";
        if(errorId)
            message += ` (ID: ${errorId})`;
        return message;
    }

    function detectImageMime(data)
    {
        let u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
        if(u8.length >= 3 && u8[0] === 0xFF && u8[1] === 0xD8 && u8[2] === 0xFF)
            return "image/jpeg";
        if(u8.length >= 8 && u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4E && u8[3] === 0x47)
            return "image/png";
        if(u8.length >= 6 && u8[0] === 0x47 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x38)
            return "image/gif";
        if(u8.length >= 12 &&
           u8[0] === 0x52 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x46 &&
           u8[8] === 0x57 && u8[9] === 0x45 && u8[10] === 0x42 && u8[11] === 0x50)
            return "image/webp";
        return "";
    }

    let freshMaskSequence = 0;

    function freshMaskUrl(url)
    {
        try {
            let parsed = new URL(url);
            if(parsed.origin === "https://r2.cotrans.touhou.ai" &&
               !parsed.username &&
               !parsed.password &&
               !parsed.search &&
               !parsed.hash &&
               /^\/mask\/[\w-]+\.png$/.test(parsed.pathname))
            {
                parsed.searchParams.set("_cotrans_retry", `${Date.now().toString(36)}-${++freshMaskSequence}-${Math.random().toString(36).slice(2)}`);
                return parsed.href;
            }
        } catch {}
        return url;
    }

    function apiUrlToWsUrl(apiBase)
    {
        let url = new URL(apiBase);
        url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
        return url.toString().replace(/\/+$/, "");
    }

    // --- Download server bridge to upstream bootstrap.js ---

    let downloadPortPromise = null;

    function getDownloadServer()
    {
        if(downloadPortPromise != null)
            return downloadPortPromise;

        downloadPortPromise = new Promise((accept, reject) => {
            let receiveMessagePort = (ev) => {
                if(ev.data?.cmd !== "download-setup")
                    return;

                window.removeEventListener("message", receiveMessagePort);
                let port = ev.ports[0];
                downloadPortPromise = Promise.resolve(port);
                accept(port);
            };

            window.addEventListener("message", receiveMessagePort);

            let e = new Event("request-download-channel", { cancelable: true });
            if(window.dispatchEvent(e))
            {
                window.removeEventListener("message", receiveMessagePort);
                downloadPortPromise = null;
                reject(new Error("GM.xmlHttpRequest isn't available"));
            }
        });
        return downloadPortPromise;
    }

    function downloadUsingServer(serverPort, { url, ...args })
    {
        return new Promise((accept, reject) => {
            if(url == null)
            {
                reject(new Error("Missing URL"));
                return;
            }

            let parsedUrl = new URL(url);
            let { port1: serverResponsePort, port2: clientResponsePort } = new MessageChannel();

            clientResponsePort.onmessage = (e) => {
                clientResponsePort.close();
                if(e.data.success)
                    accept(e.data.response);
                else
                    reject(new Error(e.data.error));
            };

            let post = serverPort.realPostMessage || serverPort.postMessage;
            post.call(serverPort, {
                url: parsedUrl.toString(),
                ...args,
            }, [serverResponsePort]);
        });
    }

    async function downloadPixivImage(url)
    {
        let server = await getDownloadServer();
        if(server == null)
            throw new Error("Downloading not available");

        return await downloadUsingServer(server, {
            url,
            headers: {
                "Cache-Control": "max-age=360000",
                Referer: "https://www.pixiv.net/",
                Origin: "https://www.pixiv.net/",
            },
        });
    }

    async function sendRequest(args)
    {
        let server = await getDownloadServer();
        if(server == null)
            throw new Error("Downloading not available");

        return await downloadUsingServer(server, args);
    }

    // --- Settings migration & UI DOM patching ---

    function migrateSettings(ppixiv)
    {
        let { settings } = ppixiv;
        if(settings.defaults)
        {
            settings.defaults.translation_translator = "offline";
            settings.defaults.translation_direction = "default";
        }

        for(let key of ["translation_translator", "translation_size", "translation_language", "translation_direction"])
        {
            let current = settings.get(key);
            let normalized = normalizeSettingValue(key, current);
            if(normalized !== current)
                settings.set(key, normalized);
        }

        if(!settings.__ppixivTranslationSetPatched)
        {
            settings.__ppixivTranslationSetPatched = true;
            let origSet = settings.set.bind(settings);
            settings.set = (key, value, ...rest) => {
                return origSet(key, normalizeSettingValue(key, value), ...rest);
            };
        }
    }

    function isOverrideSettingsDialogOpen()
    {
        for(let page of document.querySelectorAll(".settings-page"))
        {
            if(page.textContent?.includes("only affect this image"))
                return true;
        }
        return false;
    }

    function getActiveTranslationSetting(ppixiv, settingName)
    {
        if(isOverrideSettingsDialogOpen() && ppixiv.app?.displayedMediaId != null)
            return ppixiv.imageTranslations.getSettingForImage(ppixiv.app.displayedMediaId, settingName);
        return ppixiv.settings.get(settingName);
    }

    function setActiveTranslationSetting(ppixiv, settingName, value)
    {
        if(isOverrideSettingsDialogOpen() && ppixiv.app?.displayedMediaId != null)
        {
            ppixiv.imageTranslations.setSettingForImage(ppixiv.app.displayedMediaId, settingName, value);
            ppixiv.imageTranslations._callTranslationUrlsListeners?.();
            return;
        }
        ppixiv.settings.set(settingName, value);
    }

    function patchSettingsDom(ppixiv)
    {
        for(let list of document.querySelectorAll(".vertical-list"))
        {
            let items = [...list.querySelectorAll(".box-link")];
            if(items.length === 0)
                continue;

            let labelMap = new Map();
            for(let item of items)
            {
                let labelEl = item.querySelector(".label");
                if(labelEl)
                    labelMap.set(item, labelEl);
            }

            let labels = new Set([...labelMap.values()].map((el) => el.textContent?.trim()));

            // Engine dropdown: hide deprecated engines and relabel Offline -> GPT-6-luna.
            if(labels.has("DeepL") && (labels.has("Offline") || labels.has("GPT-6-luna")))
            {
                for(let [item, labelEl] of labelMap.entries())
                {
                    let text = labelEl.textContent?.trim();
                    if(DeprecatedEngineLabels.has(text))
                    {
                        item.hidden = true;
                        if(item.style)
                            item.style.display = "none";
                    }
                    else if(text === "Offline")
                        labelEl.textContent = "GPT-6-luna";
                }
            }

            // Language dropdown: hide unsupported languages and fix Vietnames typo.
            if(labels.has("English") && labels.has("Japanese"))
            {
                for(let [item, labelEl] of labelMap.entries())
                {
                    let text = labelEl.textContent?.trim();
                    if(UnsupportedLanguageLabels.has(text))
                    {
                        item.hidden = true;
                        if(item.style)
                            item.style.display = "none";
                    }
                    else if(text === "Vietnames")
                        labelEl.textContent = "Vietnamese";
                }
            }

            // Resolution dropdown: mark 2560x2560 as selected when size is "X".
            if(labels.has("1024x1024") && labels.has("2560x2560"))
            {
                let activeSize = getActiveTranslationSetting(ppixiv, "translation_size");
                if(activeSize === "X" || activeSize === "XL")
                {
                    for(let [item, labelEl] of labelMap.entries())
                        item.classList.toggle("selected", labelEl.textContent?.trim() === "2560x2560");
                }
            }

            // Text direction dropdown: inject Follow language and align labels with Cotrans.
            if((labels.has("Horizontal") || labels.has("All horizontal")) &&
               (labels.has("Vertical") || labels.has("All vertical")))
            {
                if(!labels.has("Follow language") && !list.querySelector('[data-cotrans-direction="default"]'))
                {
                    let followItem = items[0].cloneNode(true);
                    followItem.dataset.cotransDirection = "default";
                    followItem.classList.remove("selected");
                    let followLabel = followItem.querySelector(".label");
                    if(followLabel)
                        followLabel.textContent = DirectionLabels.default;
                    followItem.addEventListener("click", () => {
                        setActiveTranslationSetting(ppixiv, "translation_direction", "default");
                        patchSettingsDom(ppixiv);
                    });
                    list.insertBefore(followItem, items[0]);
                    if(followLabel)
                        labelMap.set(followItem, followLabel);
                }

                for(let labelEl of labelMap.values())
                {
                    let text = labelEl.textContent?.trim();
                    if(text === "Automatic" && labelEl.textContent !== DirectionLabels.auto)
                        labelEl.textContent = DirectionLabels.auto;
                    else if(text === "Horizontal" && labelEl.textContent !== DirectionLabels.h)
                        labelEl.textContent = DirectionLabels.h;
                    else if(text === "Vertical" && labelEl.textContent !== DirectionLabels.v)
                        labelEl.textContent = DirectionLabels.v;
                }

                let activeDirection = getActiveTranslationSetting(ppixiv, "translation_direction");
                let activeLabel = DirectionLabels[activeDirection];
                if(activeLabel)
                {
                    for(let [item, labelEl] of labelMap.entries())
                        item.classList.toggle("selected", labelEl.textContent?.trim() === activeLabel);
                }
            }
        }

        // Closed dropdown buttons inside settings pages: relabel Offline -> GPT-6-luna,
        // Vietnames -> Vietnamese, show 2560x2560 when size is "X", and align Text direction labels.
        for(let btn of document.querySelectorAll(".settings-page .menu-dropdown-button"))
        {
            let row = btn.closest(".menu-toggle");
            let rowLabel = row?.querySelector(":scope > .label-box > .label")?.textContent?.trim();
            let btnLabel = btn.querySelector(".label");
            if(!btnLabel)
                continue;

            let btnText = btnLabel.textContent?.trim();
            if(rowLabel === "Translation engine" && btnText === "Offline")
            {
                btnLabel.textContent = "GPT-6-luna";
            }
            else if(rowLabel === "Language" && btnText === "Vietnames")
            {
                btnLabel.textContent = "Vietnamese";
            }
            else if(rowLabel === "Translation resolution")
            {
                let activeSize = getActiveTranslationSetting(ppixiv, "translation_size");
                if(activeSize === "X" || activeSize === "XL")
                {
                    if(btnText !== "2560x2560")
                        btnLabel.textContent = "2560x2560";
                    btn.classList.add("selected");
                }
            }
            else if(rowLabel === "Text direction")
            {
                let activeDirection = getActiveTranslationSetting(ppixiv, "translation_direction");
                let expectedLabel = DirectionLabels[activeDirection];
                if(expectedLabel)
                {
                    if(btnText !== expectedLabel)
                        btnLabel.textContent = expectedLabel;
                    btn.classList.add("selected");
                }
            }
        }

        // Retry row: show the actual error message from ImageTranslations.
        let mediaId = ppixiv.app?.displayedMediaId;
        if(mediaId != null)
        {
            let error = ppixiv.imageTranslations.getTranslationError(mediaId);
            if(error != null)
            {
                for(let row of document.querySelectorAll(".box-link-row"))
                {
                    let labelBox = row.querySelector(":scope > .label-box");
                    let btnLabel = row.querySelector(".box-link .label");
                    if(labelBox && btnLabel?.textContent?.trim() === "Retry")
                    {
                        labelBox.hidden = false;
                        labelBox.textContent = error;
                    }
                }
            }
        }
    }

    function installDomObserver(ppixiv)
    {
        if(typeof MutationObserver === "undefined" || !document.documentElement)
            return;

        let scheduled = false;
        let schedulePatch = () => {
            if(scheduled)
                return;
            scheduled = true;
            queueMicrotask(() => {
                scheduled = false;
                patchSettingsDom(ppixiv);
            });
        };

        let observer = new MutationObserver(schedulePatch);
        observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
        for(let key of ["translation_translator", "translation_size", "translation_language", "translation_direction"])
            ppixiv.settings.addEventListener(key, schedulePatch);
        patchSettingsDom(ppixiv);
    }

    // --- Patch ppixiv.imageTranslations ---

    function patchImageTranslations(ppixiv)
    {
        let it = ppixiv.imageTranslations;
        if(it.__ppixivTranslationFixesPatched)
            return;
        it.__ppixivTranslationFixesPatched = true;

        migrateSettings(ppixiv);

        it._forceRetryIds = new Set();

        let origSettingsForImage = it._settingsForImage.bind(it);
        it._settingsForImage = function(mediaId) {
            return normalizeTranslationSettings(origSettingsForImage(mediaId));
        };

        let origSetSettingForImage = it.setSettingForImage.bind(it);
        it.setSettingForImage = function(mediaId, settingName, value) {
            return origSetSettingForImage(mediaId, settingName, normalizeSettingValue(settingName, value));
        };

        it._refreshTranslationIndicator = function() {
            let showLoadingIndicator = this._displayedMediaId != null &&
                this.getTranslationsEnabled(this._displayedMediaId) &&
                !this._translations.has(this._getIdForMediaId(this._displayedMediaId));
            setLoadingIndicator(showLoadingIndicator);
        };

        it._callTranslationUrlsListeners = function() {
            this._refreshTranslationIndicator();
            this.dispatchEvent(new Event("translation-urls-changed"));
        };

        it._checkTranslationQueue = function() {
            this._refreshTranslationIndicator();

            if(this._translationRequests.size >= MaxParallelTranslationRequests)
                return;

            let mediaId = this._displayedMediaId;
            let firstPageMediaId = getMediaIdFirstPage(mediaId);
            if(mediaId == null || !this._translateMediaIds.has(firstPageMediaId))
                return;

            let mediaInfo = ppixiv.mediaCache.getMediaInfoSync(mediaId, { full: true });
            if(mediaInfo == null)
            {
                ppixiv.mediaCache.getMediaInfo(mediaId, { full: true }).then(() => {
                    this._checkTranslationQueue();
                });
                return;
            }

            let [, currentPage] = toIllustIdAndPage(mediaId);
            let pagesToLoad = [];
            for(let page = currentPage; page < mediaInfo.pageCount; ++page)
                pagesToLoad.push(page);
            for(let page = currentPage - 1; page >= 0; --page)
                pagesToLoad.push(page);

            for(let page of pagesToLoad)
            {
                if(this._translationRequests.size >= MaxParallelTranslationRequests)
                    break;

                let pageMediaId = getMediaIdForPage(mediaId, page);
                let settings = this._settingsForImage(pageMediaId);
                let requestId = this._getIdForMediaId(pageMediaId);

                if(this._translations.has(requestId) || this._translationRequests.has(requestId))
                    continue;

                let forceRetry = this._forceRetryIds.delete(requestId);
                let promise = this._getMediaIdTranslation(pageMediaId, page, requestId, settings, { forceRetry });
                this._translationRequests.set(requestId, promise);

                promise.finally(() => {
                    this._translationRequests.delete(requestId);
                });

                promise.then(async () => {
                    await sleep(250);
                    this._checkTranslationQueue();
                    return false;
                });
            }

            this._refreshTranslationIndicator();
        };

        it._getMediaIdTranslation = async function(mediaId, page, requestId=null, settings=null, { forceRetry=false }={}) {
            let mediaInfo = ppixiv.mediaCache.getMediaInfoSync(mediaId, { full: true });
            if(mediaInfo == null)
                mediaInfo = await ppixiv.mediaCache.getMediaInfo(mediaId, { full: true });

            settings = settings ?? this._settingsForImage(mediaId);
            requestId = requestId ?? this._getIdForMediaId(mediaId);

            let translationUrl;
            try {
                translationUrl = await this._translateImage(mediaInfo, page, settings, { forceRetry });
            } catch(e) {
                let log = `Error translating ${mediaInfo.mediaId}: ${e.message}`;
                if(e instanceof TranslationError)
                    console.log(log);
                else
                    console.error(log);
                translationUrl = e;
            }

            if(translationUrl === BlankPngUrl)
                translationUrl = null;

            if(translationUrl != null && !(translationUrl instanceof Error))
                preloadImages([translationUrl]);

            this._translations.set(requestId, translationUrl);
            this._callTranslationUrlsListeners();

            if(translationUrl instanceof Error && mediaId === this._displayedMediaId)
                ppixiv.message?.show(translationUrl.message);
        };

        it._preprocessImage = async function(data) {
            let mime = detectImageMime(data);
            let isJpeg = mime === "image/jpeg";

            let blob = new Blob([data], mime ? { type: mime } : undefined);
            let blobUrl = URL.createObjectURL(blob);
            try {
                let img = document.createElement("img");
                img.src = blobUrl;

                let result = await waitForImageLoad(img);
                if(result === "failed")
                    throw new TranslationError("Failed to decode image for translation");

                let width = img.naturalWidth;
                let height = img.naturalHeight;
                let maxSize = 4096;
                let resizeBy = 1;
                resizeBy = Math.min(resizeBy, maxSize / width);
                resizeBy = Math.min(resizeBy, maxSize / height);

                if(resizeBy === 1 && isJpeg)
                    return new Blob([data], { type: "image/jpeg" });

                let canvas = document.createElement("canvas");
                canvas.width = Math.round(width * resizeBy);
                canvas.height = Math.round(height * resizeBy);

                let context = canvas.getContext("2d");
                context.drawImage(img, 0, 0, img.naturalWidth, img.naturalHeight, 0, 0, canvas.width, canvas.height);

                return await canvasToBlob(canvas, { type: "image/jpeg", quality: 0.75 });
            } finally {
                URL.revokeObjectURL(blobUrl);
            }
        };

        it._monitorTranslationTask = function(apiBase, id, pageMediaId) {
            return new Promise((resolve, reject) => {
                let ws = null;
                let deadlineTimer = null;
                let idleTimer = null;
                let pollTimer = null;
                let settled = false;
                let polling = false;
                let pollFailures = 0;

                let taskId = encodeURIComponent(id);
                let wsUrl = `${apiUrlToWsUrl(apiBase)}/task/${taskId}/event/v1`;
                let statusUrl = `${apiBase}/task/${taskId}/status/v1`;

                let closeSocket = () => {
                    if(ws == null)
                        return;
                    ws.onmessage = null;
                    ws.onerror = null;
                    ws.onclose = null;
                    try {
                        ws.close();
                    } catch {}
                    ws = null;
                };

                let cleanup = () => {
                    settled = true;
                    safeClearTimeout(deadlineTimer);
                    safeClearTimeout(idleTimer);
                    safeClearTimeout(pollTimer);
                    closeSocket();
                };

                let finish = (maskUrl) => {
                    if(settled)
                        return;
                    cleanup();
                    resolve(maskUrl);
                };

                let fail = (message) => {
                    if(settled)
                        return;
                    cleanup();
                    reject(new TranslationError(message));
                };

                let receive = (data) => {
                    if(settled || data == null || typeof data !== "object")
                        return false;

                    switch(data.type)
                    {
                    case "status":
                        if(isErrorStatus(data.status))
                        {
                            fail(`Translation error for ${pageMediaId}: ${formatCotransError(data.status, data.error_id)}`);
                            return true;
                        }
                        return true;

                    case "pending":
                        return true;

                    case "result":
                        if(typeof data.result?.translation_mask === "string" && data.result.translation_mask.length > 0)
                        {
                            finish(data.result.translation_mask);
                            return true;
                        }
                        return false;

                    case "error":
                        fail(`Translation error for ${pageMediaId}: ${formatCotransError(data.error || "error", data.error_id)}`);
                        return true;

                    case "not_found":
                        fail(`Translation error for ${pageMediaId}: ${formatCotransError("not_found")}`);
                        return true;

                    default:
                        return true;
                    }
                };

                let poll = async () => {
                    if(settled)
                        return;

                    try {
                        let text = await sendRequest({
                            url: statusUrl,
                            method: "GET",
                            responseType: "text",
                            headers: {
                                "Cache-Control": "no-cache",
                                "Pragma": "no-cache",
                            },
                        });
                        if(settled)
                            return;

                        let msg = JSON.parse(text);
                        if(!receive(msg))
                            throw new Error("Invalid status response");
                        pollFailures = 0;
                    } catch {
                        if(settled)
                            return;

                        pollFailures += 1;
                        if(pollFailures >= MaxPollFailures)
                        {
                            fail(`Could not read translation status for ${pageMediaId}. Please retry.`);
                            return;
                        }
                    }

                    if(!settled)
                        pollTimer = safeSetTimeout(poll, PollIntervalMs);
                };

                let startPolling = () => {
                    if(settled || polling)
                        return;

                    polling = true;
                    safeClearTimeout(idleTimer);
                    closeSocket();
                    poll();
                };

                let resetIdleTimer = () => {
                    safeClearTimeout(idleTimer);
                    idleTimer = safeSetTimeout(startPolling, SocketIdleTimeoutMs);
                };

                deadlineTimer = safeSetTimeout(() => {
                    fail(`Translation timed out for ${pageMediaId}. Please retry.`);
                }, StatusTimeoutMs);

                try {
                    ws = new WebSocket(wsUrl);
                    ws.onmessage = (event) => {
                        try {
                            let data = JSON.parse(event.data);
                            if(!receive(data))
                            {
                                startPolling();
                                return;
                            }
                            if(!settled)
                                resetIdleTimer();
                        } catch {
                            startPolling();
                        }
                    };
                    ws.onerror = startPolling;
                    ws.onclose = startPolling;
                    resetIdleTimer();
                } catch {
                    startPolling();
                }
            });
        };

        it._translateImage = async function(mediaInfo, page, rawSettings=null, { forceRetry=false }={}) {
            let pageMediaId = getMediaIdForPage(mediaInfo.mediaId, page);
            let settings = normalizeTranslationSettings(rawSettings ?? this._settingsForImage(mediaInfo.mediaId));
            let { size, translator, direction, detector, target_language, forceLowRes } = settings;
            let { url } = mediaInfo.getMainImageUrl(page, { forceLowRes });
            url = adjustImageUrlHostname(url);

            let file = await downloadPixivImage(url);
            if(!forceLowRes)
            {
                file = await this._preprocessImage(file);
            }
            else
            {
                let mime = detectImageMime(file);
                file = new Blob([file], mime ? { type: mime } : undefined);
            }

            let apiBase = (ppixiv.settings.get("translation_api_url") || "https://api.cotrans.touhou.ai").replace(/\/+$/, "");
            let translationApiUrl = `${apiBase}/task/upload/v1`;

            let formData = {
                size,
                translator,
                direction,
                detector,
                target_language,
                retry: forceRetry ? "true" : "false",
                file,
            };
            if(file.type)
                formData.mime = file.type;

            let responseText;
            try {
                responseText = await sendRequest({
                    url: translationApiUrl,
                    method: "POST",
                    responseType: "text",
                    formData,
                });
            } catch(e) {
                throw new TranslationError(e instanceof Error ? e.message : String(e));
            }

            let response;
            try {
                response = JSON.parse(responseText);
            } catch {
                throw new TranslationError(`Invalid translation response for ${pageMediaId}`);
            }

            if(response?.error != null)
                throw new TranslationError(`Translation error for ${pageMediaId}: ${formatCotransError(response.error, response.error_id)}`);

            if(isErrorStatus(response?.status))
                throw new TranslationError(`Translation error for ${pageMediaId}: ${formatCotransError(response.status, response.error_id)}`);

            let cachedMask = response?.result?.translation_mask ?? response?.translation_mask;
            if(typeof cachedMask === "string" && cachedMask.length > 0)
                return forceRetry ? freshMaskUrl(cachedMask) : cachedMask;

            if(typeof response?.id !== "string" || response.id.length === 0)
                throw new TranslationError(`Unexpected translation response for ${pageMediaId}: ${JSON.stringify(response)}`);

            let maskUrl = await this._monitorTranslationTask(apiBase, response.id, pageMediaId);
            return forceRetry ? freshMaskUrl(maskUrl) : maskUrl;
        };

        it.retryTranslation = function(mediaId) {
            let id = this._getIdForMediaId(mediaId);
            this._translations.delete(id);
            this._forceRetryIds.add(id);

            this._checkTranslationQueue();
            this._callTranslationUrlsListeners();
        };

        it.waitForTranslation = function(mediaId, { signal }={}) {
            return new Promise((resolve) => {
                let isReady = () => {
                    if(!this.getTranslationsEnabled(mediaId))
                        return true;
                    return this._translations.has(this._getIdForMediaId(mediaId));
                };

                if(signal?.aborted || isReady())
                {
                    resolve();
                    return;
                }

                let cleanupAbort = new AbortController();
                let done = () => {
                    cleanupAbort.abort();
                    resolve();
                };

                this.addEventListener("translation-urls-changed", () => {
                    if(isReady())
                        done();
                }, { signal: cleanupAbort.signal });

                if(signal)
                    signal.addEventListener("abort", done, { once: true, signal: cleanupAbort.signal });
            });
        };

        it.getTranslatedImage = async function(mediaId) {
            if(!this.getTranslationsEnabled(mediaId))
                return null;

            let [, page] = toIllustIdAndPage(mediaId);
            let mediaInfo = await ppixiv.mediaCache.getMediaInfo(mediaId, { full: true });
            let { url } = mediaInfo.getMainImageUrl(page);

            await this.waitForTranslation(mediaId);

            let translationUrl = this.getTranslationUrl(mediaId);
            if(translationUrl == null)
                return null;

            let canvas = document.createElement("canvas");
            let context = canvas.getContext("2d");
            let createdCanvas = false;

            for(let [idx, imageUrl] of [url, translationUrl].entries())
            {
                let img = document.createElement("img");
                let blobUrlToRevoke = null;

                if(imageUrl.startsWith("data:"))
                {
                    img.src = imageUrl;
                }
                else
                {
                    let blob = null;
                    if(idx === 1)
                    {
                        try {
                            let response = await fetch(imageUrl);
                            if(response.ok)
                                blob = await response.blob();
                        } catch {}
                    }

                    if(blob == null)
                    {
                        let arrayBuffer = await downloadPixivImage(imageUrl);
                        blob = new Blob([arrayBuffer]);
                    }

                    blobUrlToRevoke = URL.createObjectURL(blob);
                    img.src = blobUrlToRevoke;
                }

                try {
                    let imageLoadResult = await waitForImageLoad(img);
                    if(imageLoadResult === "failed")
                        return null;
                } finally {
                    if(blobUrlToRevoke != null)
                        URL.revokeObjectURL(blobUrlToRevoke);
                }

                if(!createdCanvas)
                {
                    createdCanvas = true;
                    canvas.width = img.naturalWidth;
                    canvas.height = img.naturalHeight;
                }

                context.drawImage(img, 0, 0, img.naturalWidth, img.naturalHeight, 0, 0, canvas.width, canvas.height);
            }

            return canvas;
        };

        installDomObserver(ppixiv);
    }

    function tryInit()
    {
        let ppixiv = window.ppixiv;
        if(ppixiv?.imageTranslations && ppixiv?.settings)
        {
            patchImageTranslations(ppixiv);
            return true;
        }
        return false;
    }

    if(!tryInit())
    {
        let onEventInit = () => {
            if(tryInit())
            {
                window.removeEventListener("DOMContentLoaded", onEventInit);
                window.removeEventListener("click", onEventInit, true);
            }
        };
        window.addEventListener("DOMContentLoaded", onEventInit);
        window.addEventListener("click", onEventInit, true);

        let attempts = 0;
        let timer = safeSetInterval(() => {
            attempts += 1;
            if(tryInit() || attempts >= 600)
            {
                safeClearInterval(timer);
                window.removeEventListener("DOMContentLoaded", onEventInit);
                window.removeEventListener("click", onEventInit, true);
            }
        }, 50);
    }
})();
