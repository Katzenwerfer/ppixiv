// Image translation
//
// This needs GM.xmlHttpRequest to fetch Pixiv images and make API requests.  It won't
// work in Safari, since it doesn't support @connect.

import { helpers } from '/vview/misc/helpers.js';
import { downloadPixivImage, sendRequest } from '/vview/util/gm-download.js';
import Widget from '/vview/widgets/widget.js';
import { MenuOptionOptionsSetting, MenuOptionToggleSetting, MenuOptionToggle, MenuOptionRow, MenuOptionButton } from '/vview/widgets/menu-option.js';
   
// The cotrans script seems to have no limit to the number of requests it'll start, but
// for sanity we set a request limit.
const MaxParallelTranslationRequests = 3;

const SupportedLanguages = new Set([
    "CHS", "CHT", "CSY", "NLD", "ENG", "FRA", "DEU", "HUN", "ITA", "JPN",
    "KOR", "PLK", "PTB", "ROM", "RUS", "ESP", "TRK", "UKR", "VIN",
]);
const SupportedSizes = new Set(["S", "M", "L", "X"]);
const SupportedTranslators = new Set(["offline", "deepl", "none"]);
const SupportedDirections = new Set(["default", "auto", "h", "v"]);
const SupportedDetectors = new Set(["default", "ctd"]);

const StatusTimeoutMs = 10 * 60 * 1000;
const SocketIdleTimeoutMs = 15 * 1000;
const PollIntervalMs = 2 * 1000;
const MaxPollFailures = 5;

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

export function normalizeTranslationSettings(settings={})
{
    let size = settings.size === "XL" ? "X" : settings.size;
    if(!SupportedSizes.has(size))
        size = "M";

    let translator = SupportedTranslators.has(settings.translator) ? settings.translator : "offline";
    let target_language = SupportedLanguages.has(settings.target_language) ? settings.target_language : "ENG";
    let direction = SupportedDirections.has(settings.direction) ? settings.direction : "auto";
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

export function isErrorStatus(status)
{
    return typeof status === "string" && (status === "error" || status.startsWith("error-"));
}

export function formatCotransError(code, errorId=null)
{
    if(typeof code === "string" && Object.prototype.hasOwnProperty.call(CotransErrorMessages, code))
        return CotransErrorMessages[code];

    let message = typeof code === "string" && code.length > 0 ? code : "Translation error";
    if(errorId)
        message += ` (ID: ${errorId})`;
    return message;
}

export function detectImageMime(data)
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

let _freshMaskSequence = 0;

export function freshMaskUrl(url)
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
            parsed.searchParams.set("_cotrans_retry", `${Date.now().toString(36)}-${++_freshMaskSequence}-${Math.random().toString(36).slice(2)}`);
            return parsed.href;
        }
    } catch { }
    return url;
}

export function apiUrlToWsUrl(apiBase)
{
    let url = new URL(apiBase);
    url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
    return url.toString().replace(/\/+$/, "");
}

// Map from our settings to API fields:
const AllSettings = {
    // If true, translate using a lower resolution Pixiv image.  This is usually good enough,
    // and is much faster.  Unfortunately there's no way to provide a low-res image for translation
    // and to receive a high-res result, so this causes the text to also be lower resolution.
    translation_low_res: "forceLowRes",

    // S: 1024
    // M: 1536
    // L: 2048
    // X: 2560
    translation_size: "size",

    // offline (GPT-6-luna), deepl, none
    translation_translator: "translator",

    // default, auto, h, v
    translation_direction: "direction",

    // CHS, CHT, JPN, ENG, KOR, VIN, CSY, NLD, FRA, DEU, HUN, ITA, PLK, PTB, ROM, RUS, UKR, ESP, TRK
    translation_language: "target_language",
};

class TranslationError extends Error { };

export default class ImageTranslations extends EventTarget
{
    constructor()
    {
        super();

        this._displayedMediaId = null;
        this._translateMediaIds = new Set();

        // This contains URLs to inpaint images, null if translation succeeded but was blank, or
        // exceptions for failed translations.
        this._translations = new Map();
        this._translationRequests = new Map();
        this._forceRetryIds = new Set();
        this._settingsToId = new Map();
        this._mediaIdSettingsOverrides = new Map();

        // Start translations if needed when settings change.
        for(let settingsKey of Object.keys(AllSettings))
        {
            ppixiv.settings.addEventListener(settingsKey, () => {
                this._checkTranslationQueue();
                this._callTranslationUrlsListeners();
            });
        }
    }

    // Return true if image translation is supported.
    get supported()
    {
        return !ppixiv.native && !ppixiv.ios;
    }

    // Fire an event if translation URLs may have changed: we have a new translation, or settings
    // have changed.
    _callTranslationUrlsListeners()
    {
        this._refreshTranslationIndicator();
        this.dispatchEvent(new Event("translation-urls-changed"));
    }

    // Set the media ID that the viewer is currently displaying.  We'll only actively
    // request translations for pages on the post that's currently being viewed, and
    // cancel pending translations if we navigate away from it.
    setDisplayedMediaId(mediaId)
    {
        this._displayedMediaId = mediaId;
        this._checkTranslationQueue();
    }

    // Enable or disable translations for the given media ID.
    setTranslationsEnabled(mediaId, enabled)
    {
        mediaId = helpers.mediaId.getMediaIdFirstPage(mediaId);

        if(enabled)
            this._translateMediaIds.add(mediaId);
        else
            this._translateMediaIds.delete(mediaId);

        this._checkTranslationQueue();

        // Fire callbacks if we turn translations on or off.
        this._callTranslationUrlsListeners();
    }

    getTranslationsEnabled(mediaId)
    {
        mediaId = helpers.mediaId.getMediaIdFirstPage(mediaId);
        return this._translateMediaIds.has(mediaId);
    }

    _checkTranslationQueue()
    {
        this._refreshTranslationIndicator();

        // Stop if we're running the maximum number of requests.
        if(this._translationRequests.size >= MaxParallelTranslationRequests)
            return;

        // Stop if we're not displaying an image that we want translations for.
        let mediaId = this._displayedMediaId;
        let firstPageMediaId = helpers.mediaId.getMediaIdFirstPage(mediaId);
        if(mediaId == null || !this._translateMediaIds.has(firstPageMediaId))
            return;

        // Get media info for the post we're viewing.  If it isn't available yet, request it and
        // come back when it's cached.  We need full info so we have URLs for manga pages.
        let mediaInfo = ppixiv.mediaCache.getMediaInfoSync(mediaId, { full: true });
        if(mediaInfo == null)
        {
            ppixiv.mediaCache.getMediaInfo(mediaId, { full: true }).then(() => {
                console.log("Check queue after fetching info");
                this._checkTranslationQueue();
            });
            return;
        }

        // Make a list of pages for this image in the order we want to load them.  Start on the page
        // the user is currently on and load to the end, then load backwards to page 0.  This tries to
        // load images the user is more likely to be viewing soon first.
        let [_, currentPage] = helpers.mediaId.toIllustIdAndPage(mediaId);
        let pagesToLoad = [];
        for(let page = currentPage; page < mediaInfo.pageCount; ++page)
            pagesToLoad.push(page);
        for(let page = currentPage-1; page >= 0; --page)
            pagesToLoad.push(page);

        for(let page of pagesToLoad)
        {
            // Stop once we've started the maximum number of requests.  We'll come back and start
            // more as they finish.
            if(this._translationRequests.size >= MaxParallelTranslationRequests)
                break;

            let pageMediaId = helpers.mediaId.getMediaIdForPage(mediaId, page);
            let settings = this._settingsForImage(pageMediaId);
            let requestId = this._getIdForMediaId(pageMediaId);

            // Skip this page if we already have it, or if a request is already queued.
            if(this._translations.has(requestId) || this._translationRequests.has(requestId))
                continue;

            let forceRetry = this._forceRetryIds.delete(requestId);

            // Start this translation.
            let promise = this._getMediaIdTranslation(pageMediaId, page, requestId, settings, { forceRetry });
            this._translationRequests.set(requestId, promise);

            // Remove the request from the list when the promise finishes.
            promise.finally(() => {
                this._translationRequests.delete(requestId);
            });

            promise.then(async() => {
                // Delay a little before starting more requests, as an extra safety in case
                // something is wrong
                await helpers.other.sleep(250);

                // See if we need to start another request when each promise finishes.  Only do
                // this on success, so we don't get stuck in a loop if the promises are throwing.
                this._checkTranslationQueue();

                return false;
            });
        }

        this._refreshTranslationIndicator();
    }

    // Set loadingTranslation if the loading indicator should be visible.
    _refreshTranslationIndicator()
    {
        // Show the indicator if we want translations for the current image and don't have it yet.
        let showLoadingIndicator = this._displayedMediaId != null &&
            this.getTranslationsEnabled(this._displayedMediaId) &&
            !this._translations.has(this._getIdForMediaId(this._displayedMediaId));
        helpers.html.setDataSet(document.documentElement.dataset, "loadingTranslation", showLoadingIndicator);
    }

    async _getMediaIdTranslation(mediaId, page, requestId=null, settings=null, { forceRetry=false }={})
    {
        console.log(`Requesting translation for ${mediaId}`);

        let mediaInfo = ppixiv.mediaCache.getMediaInfoSync(mediaId, { full: true });
        console.assert(mediaInfo != null);

        settings = settings ?? this._settingsForImage(mediaId);
        requestId = requestId ?? this._getIdForMediaId(mediaId);

        let translationUrl;
        try {
            translationUrl = await this._translateImage(mediaInfo, page, settings, { forceRetry });
        } catch(e) {
            // Only log this as an error if it's something other than a TranslationError, so
            // we don't spam stack traces for API errors.
            let log = `Error translating ${mediaInfo.mediaId}: ${e.message}`;
            if(e instanceof TranslationError)
                console.log(log);
            else
                console.error(log);

            // Store the exception as the result.
            translationUrl = e;
        }

        // If this URL is returned, there's no translation for this image.
        let blankImage = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVQI12NgYAAAAAMAASDVlMcAAAAASUVORK5CYII=";
        if(translationUrl == blankImage)
            translationUrl = null;

        // Preload the translation image.  Don't wait for this.
        if(translationUrl != null && !(translationUrl instanceof Error))
            helpers.other.preloadImages([translationUrl]);

        // Store the translation URL under the captured request key.
        this._translations.set(requestId, translationUrl);

        // Trigger a refresh for this image now that we have its translation image.
        this._callTranslationUrlsListeners();
    }

    // Return the translation overlay URL for the given media ID if we have one and translations
    // for this image are enabled.
    getTranslationUrl(mediaId)
    {
        // Don't return the translation URL if translations for this image aren't enabled, even
        // if we know it.
        let firstPageMediaId = helpers.mediaId.getMediaIdFirstPage(mediaId);
        if(!this._translateMediaIds.has(firstPageMediaId))
            return null;

        let url = this._translations.get(this._getIdForMediaId(mediaId));
        if(url instanceof Error)
            return null;
        else
            return url;
    }

    // If an error occurred translating mediaId, return it as a string.  Otherwise, return null.
    getTranslationError(mediaId)
    {
        // Don't display any errors if translations for this image have been turned back off.
        let firstPageMediaId = helpers.mediaId.getMediaIdFirstPage(mediaId);
        if(!this._translateMediaIds.has(firstPageMediaId))
            return null;

        let url = this._translations.get(this._getIdForMediaId(mediaId));
        if(url instanceof Error)
            return url.message;
        else
            return null;
    }

    // Clear any cached translation or error for mediaId and force a fresh retry.
    retryTranslation(mediaId)
    {
        let id = this._getIdForMediaId(mediaId);
        this._translations.delete(id);
        this._forceRetryIds.add(id);

        this._checkTranslationQueue();
        this._callTranslationUrlsListeners();
    }

    // Return current settings for mediaId.
    _settingsForImage(mediaId)
    {
        let settings = {
            // "ctd" is the only option for this, so we don't have a setting for it.
            detector: "default",
        };

        // If we have overrides for this image, overlay them on top.
        let overrides = this._mediaIdSettingsOverrides.get(mediaId) ?? {};

        for(let [settingsKey, apiKey] of Object.entries(AllSettings))
            settings[apiKey] = overrides[settingsKey] ?? ppixiv.settings.get(settingsKey);

        return normalizeTranslationSettings(settings);
    }

    // Return a settings object for a single media ID.  This can be used interchangably with
    // ppixiv.settings to edit settings for one media ID.
    getSettingHandlerForImage(mediaId)
    {
        return {
            get: (settingName) => {
                return this.getSettingForImage(mediaId, settingName);
            },
            set: (settingName, value) => {
                this.setSettingForImage(mediaId, settingName, value);
                this._callTranslationUrlsListeners();
            },

            // This isn't used.
            addEventListener: () => null,
        };
    }

    // Get and set settings overrides for a single media ID.  Setting names are the same as
    // the equivalent regular settings names.  Setting an override to the current global setting
    // removes the override.  These aren't stored between sessions.
    getSettingForImage(mediaId, settingName)
    {
        let defaultValue = ppixiv.settings.get(settingName);
        let overrides = this._mediaIdSettingsOverrides.get(mediaId);
        if(overrides == null)
            return defaultValue;

        return overrides[settingName] ?? defaultValue;
    }

    setSettingForImage(mediaId, settingName, value)
    {
        mediaId = helpers.mediaId.getMediaIdFirstPage(mediaId);

        let overrides = this._mediaIdSettingsOverrides.get(mediaId);
        if(overrides == null)
        {
            overrides = {};
            this._mediaIdSettingsOverrides.set(mediaId, overrides);
        }

        let defaultValue = ppixiv.settings.get(settingName);
        if(value == defaultValue)
            delete overrides[settingName];
        else
            overrides[settingName] = value;

        this._checkTranslationQueue();
    }

    // Return a string identifying a specific set of settings.
    _idForSettings(settings)
    {
        settings = JSON.stringify(settings);
        let settingsId = this._settingsToId.get(settings);
        if(settingsId != null)
            return settingsId;

        settingsId = this._settingsToId.size;
        this._settingsToId.set(settings, settingsId);
        return settingsId;
    }

    // Get the ID to use for storing the given media ID in _translatedUrls and _translationRequests.
    // This ties them to the current set of settings, so we'll request new translation images if settings
    // change, and not need to request them again if the settings change is reverted.
    _getIdForMediaId(mediaId)
    {
        let settings = this._settingsForImage(mediaId);
        let settingsId = this._idForSettings(settings);
        return `${mediaId}|${settingsId}`;
    }

    // Request an image translation.  Return the translation URL, or throw TranslationError on error.
    async _translateImage(mediaInfo, page, rawSettings=null, { forceRetry=false }={})
    {
        let pageMediaId = helpers.mediaId.getMediaIdForPage(mediaInfo.mediaId, page);
        let settings = normalizeTranslationSettings(rawSettings ?? this._settingsForImage(mediaInfo.mediaId));
        let { size, translator, direction, detector, target_language, forceLowRes } = settings;
        let { url } = mediaInfo.getMainImageUrl(page, { forceLowRes });
        url = helpers.pixiv.adjustImageUrlHostname(url);

        // Download the image.
        console.log(`Downloading image for translation: ${url}`);
        let file = await downloadPixivImage(url);
        console.log(`Got image: ${url}`);

        // Run preprocessing.  This isn't needed if we're using the low-res image.
        if(!forceLowRes)
            file = await this._preprocessImage(file);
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
            console.log(`Sending image for translation: ${url}`);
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

        // Check for immediate error or status failure.
        if(response?.error != null)
            throw new TranslationError(`Translation error for ${pageMediaId}: ${formatCotransError(response.error, response.error_id)}`);

        if(isErrorStatus(response?.status))
            throw new TranslationError(`Translation error for ${pageMediaId}: ${formatCotransError(response.status, response.error_id)}`);

        // Return cached result if present (live Cotrans returns response.result.translation_mask).
        let cachedMask = response?.result?.translation_mask ?? response?.translation_mask;
        if(typeof cachedMask === "string" && cachedMask.length > 0)
        {
            console.log(`Cached translation result for ${pageMediaId}: ${cachedMask}`);
            return forceRetry ? freshMaskUrl(cachedMask) : cachedMask;
        }

        if(typeof response?.id !== "string" || response.id.length === 0)
            throw new TranslationError(`Unexpected translation response for ${pageMediaId}: ${JSON.stringify(response)}`);

        let maskUrl = await this._monitorTranslationTask(apiBase, response.id, pageMediaId);
        return forceRetry ? freshMaskUrl(maskUrl) : maskUrl;
    }

    // Monitor a submitted Cotrans task via WebSocket, falling back to HTTP status polling
    // if the socket goes idle, errors, or closes before a result arrives.
    _monitorTranslationTask(apiBase, id, pageMediaId)
    {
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
                } catch { }
                ws = null;
            };

            let cleanup = () => {
                settled = true;
                clearTimeout(deadlineTimer);
                clearTimeout(idleTimer);
                clearTimeout(pollTimer);
                closeSocket();
            };

            let finish = (maskUrl) => {
                if(settled)
                    return;
                cleanup();
                console.log(`Translation result for ${pageMediaId}: ${maskUrl}`);
                resolve(maskUrl);
            };

            let fail = (message) => {
                if(settled)
                    return;
                cleanup();
                reject(new TranslationError(message));
            };

            let receive = (data) => {
                if(settled)
                    return false;

                if(data == null || typeof data !== "object")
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
                    console.log(`Unknown translation queue message for ${pageMediaId}:`, data);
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
                    pollTimer = setTimeout(poll, PollIntervalMs);
            };

            let startPolling = () => {
                if(settled || polling)
                    return;

                polling = true;
                clearTimeout(idleTimer);
                closeSocket();
                poll();
            };

            let resetIdleTimer = () => {
                clearTimeout(idleTimer);
                idleTimer = setTimeout(startPolling, SocketIdleTimeoutMs);
            };

            deadlineTimer = setTimeout(() => {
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
    }

    async _preprocessImage(data)
    {
        let mime = detectImageMime(data);
        let isJpeg = mime === "image/jpeg";

        // Load the image to get its resolution.
        let blob = new Blob([data], mime ? { type: mime } : undefined);
        let blobUrl = URL.createObjectURL(blob);
        try {
            let img = document.createElement("img");
            img.src = blobUrl;

            let result = await helpers.other.waitForImageLoad(img);
            if(result == "failed")
                throw new TranslationError("Failed to decode image for translation");

            // Reduce the image dimensions to the max size.  Cotrans accepts up to 4096px
            // client-side so 2560px ("X") detection resolution is not throttled.
            let width = img.naturalWidth;
            let height = img.naturalHeight;
            let maxSize = 4096;
            let resizeBy = 1;
            resizeBy = Math.min(resizeBy, maxSize / width);
            resizeBy = Math.min(resizeBy, maxSize / height);

            // If this image is already a JPEG and doesn't need to be downscaled, wrap the
            // original bytes in a typed Blob.
            if(resizeBy == 1 && isJpeg)
                return new Blob([data], { type: "image/jpeg" });

            // Draw the image into a canvas.
            let canvas = document.createElement("canvas");
            canvas.width = Math.round(width * resizeBy);
            canvas.height = Math.round(height * resizeBy);

            let context = canvas.getContext("2d");
            context.drawImage(img, 0, 0, img.naturalWidth, img.naturalHeight, 0, 0, canvas.width, canvas.height);

            // Encode to a JPEG.  They encode much more quickly than PNGs and there's no reason to spend
            // time sending a big PNG.
            return await helpers.other.canvasToBlob(canvas, { type: "image/jpeg", quality: 0.75 });
        } finally {
            URL.revokeObjectURL(blobUrl);
        }
    }

    // Return a canvas with the given image and its translation composited, or null if we weren't
    // able to load a translation.
    async getTranslatedImage(mediaId)
    {
        // Translations must already be enabled for this post.
        if(!this.getTranslationsEnabled(mediaId))
            return null;

        let [_, page] = helpers.mediaId.toIllustIdAndPage(mediaId);
        let mediaInfo = await ppixiv.mediaCache.getMediaInfo(mediaId, { full: true });

        // Even if translations are using the low-res image, download the full image for saving.
        let { url } = mediaInfo.getMainImageUrl(page);

        // Wait for the translation to complete if needed.
        await this.waitForTranslation(mediaId);

        // The translation URL will be null if there's no translated text on this page or if translation failed.
        let translationUrl = this.getTranslationUrl(mediaId);
        if(translationUrl == null)
            return null;

        // Composite the images together.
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
                    } catch { }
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
                let imageLoadResult = await helpers.other.waitForImageLoad(img);
                if(imageLoadResult == "failed")
                {
                    console.log(`Image load failed: ${imageUrl}`);
                    return null;
                }
            } finally {
                if(blobUrlToRevoke != null)
                    URL.revokeObjectURL(blobUrlToRevoke);
            }

            // Set up the canvas when we get the main image.
            if(!createdCanvas)
            {
                createdCanvas = true;
                canvas.width = img.naturalWidth;
                canvas.height = img.naturalHeight;
            }

            context.drawImage(img, 0, 0, img.naturalWidth, img.naturalHeight, 0, 0, canvas.width, canvas.height);
        }
        
        return canvas;
    }

    // If translations are enabled for mediaId, wait for the translation result.  If translations
    // are turned off, return immediately.
    waitForTranslation(mediaId, { signal }={})
    {
        return new Promise((resolve) => {
            // Return true if we should resolve.
            let isReady = () =>
            {
                if(!this.getTranslationsEnabled(mediaId))
                {
                    console.error(`Translations not enabled for ${mediaId}`);
                    return true;
                }

                return this._translations.has(this._getIdForMediaId(mediaId));
            }

            // Just resolve now if the result is already ready or already aborted.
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
    }
}

// A MenuOptionToggle to toggle translation for an image.
export class MenuOptionToggleImageTranslation extends MenuOptionToggle
{
    constructor({ mediaId, ...options })
    {
        super({
            label: "Translate this image",
            onclick: (e) => this.value = !this.value,
            ...options
        });

        this.mediaId = mediaId;
    }

    refresh()
    {
        super.refresh();
        this.checkbox.checked = this.value;
    }

    get value()
    {
        return ppixiv.imageTranslations.getTranslationsEnabled(this.mediaId);
    }

    set value(value)
    {
        ppixiv.imageTranslations.setTranslationsEnabled(this.mediaId, value);
        this.refresh();
    }
}

// Show translation errors and allow retrying.
export class MenuOptionRetryTranslation extends MenuOptionRow
{
    constructor({ mediaId, ...options })
    {
        super({
            label: "There was an error translating this image",
            onclick: (e) => this.value = !this.value,
            ...options
        });

        new MenuOptionButton({
            icon: "wallpaper",
            label: "Retry",
            container: this.root,
            onclick: () => {
                ppixiv.imageTranslations.retryTranslation(this.mediaId);
            },
        });

        ppixiv.imageTranslations.addEventListener("translation-urls-changed", () => this.refresh(), this._signal);

        this.mediaId = mediaId;
    }

    refresh()
    {
        super.refresh();

        let error = ppixiv.imageTranslations.getTranslationError(this.mediaId);
        this.visible = error;
    }
}

function createTranslationSettingsWidget({ globalOptions, editOverrides })
{
    // If we're editing overrides, use the settings handler for this image.  Otherwise, just edit
    // settings normally.  We access the current media ID directly here (noromal settings pages
    // don't need it, so it's not propagated here) and assume the current image won't change
    // while a dialog is open.
    let settings = ppixiv.settings;
    let displayedMediaId = ppixiv.app.displayedMediaId;
    if(editOverrides)
        settings = editOverrides? ppixiv.imageTranslations.getSettingHandlerForImage(displayedMediaId):ppixiv.settings;

    return {
        // Translation settings
        translateThisImage: () => {
            // This is only used if we have a valid media ID.
            return new MenuOptionToggleImageTranslation({
                ...globalOptions,
                mediaId: displayedMediaId,
            });
        },

        translationLanguage: () => {
            return new MenuOptionOptionsSetting({
                ...globalOptions,
                setting: "translation_language",
                settings,
                label: "Language",
                values: {
                    ENG: "English",
                    CHS: "Chinese (Simplified)",
                    CHT: "Chinese (Traditional)",
                    CSY: "Czech",
                    NLD: "Dutch",
                    FRA: "French",
                    DEU: "German",
                    HUN: "Hungarian",
                    ITA: "Italian",
                    JPN: "Japanese",
                    KOR: "Korean",
                    PLK: "Polish",
                    PTB: "Portuguese (Brazil)",
                    ROM: "Romanian",
                    RUS: "Russian",
                    ESP: "Spanish",
                    TRK: "Turkish",
                    UKR: "Ukrainian",
                    VIN: "Vietnames",
                    ARA: "Arabic",
                    SRP: "Serbian",
                    HRV: "Croatian",
                },
            });
        },

        translationTranslator: () => {
            return new MenuOptionOptionsSetting({
                ...globalOptions,
                setting: "translation_translator",
                settings,
                label: "Translation engine",
                values: {
                    "gpt3.5": "GPT3.5",
                    googleL: "Google",
                    youdao: "Youdao",
                    baidu: "Baidu",
                    deepl: "DeepL",
                    papago: "Papago",
                    offline: "Offline",
                    none: "None (remove text)",
                },
            });
        },

        translationLowRes: () => {
            return new MenuOptionToggleSetting({
                ...globalOptions,
                setting: "translation_low_res",
                settings,
                label: "Use low res image for translations (faster)",
            });
        },

        translationSize: () => {
            return new MenuOptionOptionsSetting({
                ...globalOptions,
                setting: "translation_size",
                settings,
                label: "Translation resolution",
                values: {
                    S: "1024x1024",
                    M: "1536x1536",
                    L: "2048x2048",
                    XL: "2560x2560",
                },
            });
        },

        translationDirection: () => {
            return new MenuOptionOptionsSetting({
                ...globalOptions,
                setting: "translation_direction",
                settings,
                label: "Text direction",
                values: {
                    auto: "Automatic",
                    h: "Horizontal",
                    v: "Vertical",
                },
            });
        },        
    
        retryTranslation: () => {
            return new MenuOptionRetryTranslation({
                ...globalOptions,
                mediaId: displayedMediaId,
            });
        },
    }
}

// Create settings widgets.  If editOverrides is true, edit settings overrides for the current image.
export function createTranslationSettingsWidgets({ globalOptions, editOverrides })
{
    let settingsWidgets = createTranslationSettingsWidget({ globalOptions, editOverrides });

    // If this is the override settings page, add the explanation header.
    if(editOverrides)
    {
        new Widget({
            ...globalOptions,
            template: `
                <div style="padding: 0.5em;">
                    These settings will only affect this image, and aren't saved.  Settings for
                    all images can be changed from settings.
                </div>
            `,
        });

        settingsWidgets.translateThisImage();
    }

    settingsWidgets.translationLanguage();
    settingsWidgets.translationTranslator();
    // settingsWidgets.translationLowRes();
    settingsWidgets.translationSize();
    settingsWidgets.translationDirection();
    settingsWidgets.retryTranslation();
}
