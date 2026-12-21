// ==UserScript==
// @name        ppixiv - Artist Tag Fixes
// @author      Katzenwerfer
// @namespace   katzenwerfer-ppixiv
// @version     1.0.1
// @description Companion fix for upstream ppixiv: avoid reloading artist tags on dropdown close and scope artist tag results/lists by Works/Illusts/Manga.
// @match       https://www.pixiv.net/*
// @run-at      document-start
// @grant       none
// ==/UserScript==

(() => {
    if (window.top !== window.self)
        return;

    const nativeSetTimeout = window.setTimeout;
    const nativeFetch = window.fetch.bind(window);

    function getTypeForUrl(dataSource) {
        if (dataSource.viewingType === "illustrations")
            return "illusts";
        if (dataSource.viewingType === "manga")
            return "manga";
        return "illustmanga";
    }

    async function fetchPixivJson(url) {
        const fetchFn = window.realFetch || nativeFetch;
        const response = await fetchFn(url, {
            credentials: "same-origin",
            headers: { Accept: "application/json" },
        });
        try {
            const json = await response.json();
            return json ?? { error: true, message: "Invalid response" };
        } catch {
            return { error: true, message: `${response.status} ${response.statusText}` };
        }
    }

    function patchArtistPrototype(proto) {
        if (!proto || proto.__artistTagViewingTypePatched)
            return false;
        proto.__artistTagViewingTypePatched = true;

        const origLoadPageInternal = proto.loadPageInternal;
        proto.loadPageInternal = async function(page) {
            const currentTag = this.currentTag;
            const typeForUrl = getTypeForUrl(this);
            if (currentTag == null || typeForUrl === "illustmanga")
                return origLoadPageInternal.call(this, page);

            this.translatedTags = await window.ppixiv.tagTranslations.getTranslations([currentTag], "en");
            this.callUpdateListeners();

            const userInfoPromise = this._loadUserInfo();
            const params = new URLSearchParams({
                tag: currentTag,
                offset: String((page - 1) * 48),
                limit: "48",
            });
            const result = await fetchPixivJson(`/ajax/user/${this.viewingUserId}/${typeForUrl}/tag?${params.toString()}`);

            await userInfoPromise;

            const works = result?.body?.works || [];
            for (const item of works) {
                if (this.userInfo) {
                    item.userName = this.userInfo.name;
                    item.profileImageUrl = this.userInfo.imageBig;
                }
            }

            const mediaIds = works.map((illustData) => `illust:${illustData.id}-0`);
            await window.ppixiv.mediaCache.addMediaInfosPartial(works, "normal");

            return { mediaIds };
        };

        proto.getUserTags = async function(userInfo) {
            const typeForUrl = getTypeForUrl(this);
            const cached = userInfo.frequentTagsByType?.[typeForUrl] ??
                (typeForUrl === "illustmanga" ? userInfo.frequentTags : null);
            if (cached)
                return Array.from(cached);

            const result = await fetchPixivJson(`/ajax/user/${userInfo.userId}/${typeForUrl}/tags?all=1`);
            userInfo.frequentTagsByType ??= {};
            if (result?.error || !Array.isArray(result?.body)) {
                console.error("Error fetching tags for user " + userInfo.userId + ": " + result?.error);
                userInfo.frequentTagsByType[typeForUrl] = [];
                if (typeForUrl === "illustmanga")
                    userInfo.frequentTags = userInfo.frequentTagsByType[typeForUrl];
                return Array.from(userInfo.frequentTagsByType[typeForUrl]);
            }

            result.body.sort((lhs, rhs) => rhs.cnt - lhs.cnt);

            const translations = [];
            for (const tagInfo of result.body) {
                if (!tagInfo.tag_translation)
                    continue;
                translations.push({
                    tag: tagInfo.tag,
                    translation: { en: tagInfo.tag_translation },
                });
            }
            window.ppixiv.tagTranslations.addTranslations(translations);

            userInfo.frequentTagsByType[typeForUrl] = result.body;
            if (typeForUrl === "illustmanga")
                userInfo.frequentTags = result.body;

            return Array.from(userInfo.frequentTagsByType[typeForUrl]);
        };

        return true;
    }

    function tryPatchSiteArtist() {
        const site = window.ppixiv?.site;
        if (!site?.getDataSourceForUrl)
            return false;

        try {
            const ArtistClass = site.getDataSourceForUrl(new URL("https://www.pixiv.net/users/1/artworks"));
            if (ArtistClass?.prototype)
                return patchArtistPrototype(ArtistClass.prototype);
        } catch {
            // Site may not be initialized yet.
        }
        return false;
    }

    function findArtistUIWidget(button) {
        let node = button;
        while (node) {
            const widget = node.widget;
            if (widget?.tagDropdown && widget?.dataSource)
                return widget;
            node = node.parentElement;
        }
        return null;
    }

    function patchArtistUI(button) {
        const ui = findArtistUIWidget(button);
        if (!ui || ui.__artistTagFixesPatched)
            return;
        ui.__artistTagFixesPatched = true;

        const proto = Object.getPrototypeOf(ui.dataSource);
        if (proto)
            patchArtistPrototype(proto);

        const origOnVisibilityChanged = ui.tagDropdown.onvisibilitychanged;
        ui.tagDropdown.onvisibilitychanged = (opener) => {
            if (opener.visible)
                origOnVisibilityChanged?.(opener);
        };
    }

    function scanArtistButtons(root) {
        if (root.matches?.(".member-tags-button"))
            patchArtistUI(root);
        for (const button of root.querySelectorAll(".member-tags-button"))
            patchArtistUI(button);
    }

    function pollForSite() {
        if (tryPatchSiteArtist())
            return;
        const setTimer = window.realSetTimeout || nativeSetTimeout;
        setTimer(pollForSite, 50);
    }

    function install() {
        pollForSite();

        const root = document.documentElement || document;
        scanArtistButtons(root);

        const observer = new MutationObserver((mutations) => {
            for (const mutation of mutations) {
                for (const node of mutation.addedNodes) {
                    if (node.nodeType === 1)
                        scanArtistButtons(node);
                }
            }
        });
        observer.observe(root, { childList: true, subtree: true });
    }

    install();
})();
