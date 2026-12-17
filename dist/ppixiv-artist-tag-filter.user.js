// ==UserScript==
// @name        ppixiv - Artist Tag Filter
// @author      Katzenwerfer
// @namespace   katzenwerfer-ppixiv
// @version     1.0.0
// @description Companion enhancement for upstream ppixiv: show all artist tags with inline counts, original-tag tooltips, and a sticky real-time search input.
// @match       https://www.pixiv.net/*
// @run-at      document-start
// @grant       none
// ==/UserScript==

(() => {
    if (window.top !== window.self)
        return;

    const STYLE_ID = "ppixiv-artist-tag-filter-style";
    const nativeCreateElement = document.createElement.bind(document);

    function ensureStyle() {
        if (document.getElementById(STYLE_ID))
            return;

        const style = document.realCreateElement
            ? document.realCreateElement("style")
            : nativeCreateElement("style");
        style.id = STYLE_ID;
        style.textContent = `
.data-source-tag-list .tag-entry {
    gap: 0.75em;
}
.data-source-tag-list .tag-entry > .label-box {
    min-width: 0;
    flex: 1 1 auto;
    overflow: hidden;
}
.data-source-tag-list .tag-entry > .label-box > .label {
    overflow: hidden;
    text-overflow: ellipsis;
}
.data-source-tag-list .tag-entry > .tag-count {
    flex: 0 0 auto;
    margin-left: auto;
    opacity: 0.65;
    font-size: 0.85em;
}
.artist-tag-dropdown {
    display: flex;
    flex-direction: column;
    overflow: hidden;
}
.artist-tag-dropdown .artist-tag-search-box {
    flex: 0 0 auto;
    padding: 0.25em;
    border-bottom: 1px solid rgba(255, 255, 255, 0.15);
}
.artist-tag-dropdown .artist-tag-search-box input {
    width: 100%;
    box-sizing: border-box;
    padding: 0.25em 0.5em;
}
.artist-tag-dropdown .artist-tag-list {
    flex: 1 1 auto;
    min-height: 0;
    overflow-x: hidden;
    overflow-y: auto;
}
.artist-tag-dropdown .artist-tag-empty {
    padding: 0.5em 0.75em;
    opacity: 0.65;
    font-style: italic;
}
`;
        (document.head || document.documentElement).appendChild(style);
    }

    function clearElement(node) {
        while (node.firstChild)
            node.removeChild(node.firstChild);
    }

    function createCleanTemplate(dropdownRoot) {
        const sample = dropdownRoot.querySelector(".tag-entry");
        if (!sample)
            return null;

        const tpl = sample.cloneNode(true);
        tpl.classList.remove("selected", "recent");
        delete tpl.dataset.default;
        delete tpl.dataset.popup;
        tpl.removeAttribute("data-popup");
        tpl.removeAttribute("title");
        const labelEl = tpl.querySelector(".label");
        if (labelEl)
            labelEl.innerText = "";
        for (const countEl of tpl.querySelectorAll(".tag-count"))
            countEl.remove();
        return tpl;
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

    function upgradeDropdown(dropdown, ui) {
        if (!dropdown?.root || dropdown.__artistTagFilterUpgraded)
            return dropdown;
        dropdown.__artistTagFilterUpgraded = true;

        const { dataSource, tagDropdown } = ui;
        const tagEntryTemplate = createCleanTemplate(dropdown.root);

        dropdown.root.classList.add("artist-tag-dropdown");
        dropdown.root.classList.remove("vertical-list");
        clearElement(dropdown.root);

        const searchBox = document.createElement("div");
        searchBox.className = "artist-tag-search-box keep-menu-open";

        const searchInput = document.createElement("input");
        searchInput.type = "search";
        searchInput.className = "artist-tag-search-input";
        searchInput.placeholder = "Filter tags...";
        searchInput.autocomplete = "off";
        searchInput.spellcheck = false;
        searchBox.appendChild(searchInput);

        const tagList = document.createElement("div");
        tagList.className = "artist-tag-list vertical-list";

        const emptyMessage = document.createElement("div");
        emptyMessage.className = "artist-tag-empty";
        emptyMessage.innerText = "No matching tags";
        emptyMessage.hidden = true;

        dropdown.root.appendChild(searchBox);
        dropdown.root.appendChild(tagList);

        dropdown.searchInput = searchInput;
        dropdown.tagList = tagList;
        dropdown.emptyMessage = emptyMessage;

        dropdown.focusSearchInput = () => {
            searchInput.focus();
        };

        dropdown.applyFilter = () => {
            const query = searchInput.value.trim().toLowerCase();
            let visibleCount = 0;

            for (const entry of tagList.querySelectorAll(".tag-entry")) {
                if (query === "") {
                    entry.hidden = false;
                    visibleCount++;
                } else if (entry.dataset.default) {
                    entry.hidden = true;
                } else {
                    const matches = (entry.dataset.searchText || "").includes(query);
                    entry.hidden = !matches;
                    if (matches)
                        visibleCount++;
                }
            }

            emptyMessage.hidden = query === "" || visibleCount > 0;
        };

        searchInput.addEventListener("keydown", (e) => {
            e.stopPropagation();

            if (e.key === "Enter") {
                e.preventDefault();
                for (const entry of tagList.querySelectorAll(".tag-entry")) {
                    if (!entry.hidden) {
                        entry.click();
                        break;
                    }
                }
            } else if (e.key === "Escape") {
                e.preventDefault();
                if (searchInput.value) {
                    searchInput.value = "";
                    dropdown.applyFilter();
                } else {
                    tagDropdown.visible = false;
                }
            }
        });

        searchInput.addEventListener("input", () => dropdown.applyFilter());

        const addTagEntry = (tagInfo) => {
            const tag = tagInfo.tag;
            let translatedTag = tag;
            if (dataSource.translatedTags && dataSource.translatedTags[tag])
                translatedTag = dataSource.translatedTags[tag];

            let a;
            if (tagEntryTemplate) {
                a = tagEntryTemplate.cloneNode(true);
            } else {
                a = document.createElement("a");
                a.className = "box-link tag-entry";
                a.href = "#";
                a.dataset.type = "artist-tag";
                const labelBox = document.createElement("div");
                labelBox.className = "label-box";
                const label = document.createElement("span");
                label.className = "label";
                labelBox.appendChild(label);
                a.appendChild(labelBox);
            }

            const labelEl = a.querySelector(".label");
            if (labelEl)
                labelEl.innerText = translatedTag;

            if (tagInfo.recent)
                a.classList.add("recent");

            if (translatedTag !== tag)
                a.title = tag;

            a.dataset.searchText = [tag, translatedTag, tagInfo.tag_romaji, tagInfo.tag_yomigana]
                .filter(Boolean)
                .join("\n")
                .toLowerCase();

            if (tag !== "All" && tagInfo.cnt != null) {
                const countSpan = document.createElement("span");
                countSpan.className = "tag-count";
                countSpan.innerText = tagInfo.cnt;
                a.appendChild(countSpan);
            }

            dataSource.setItem(a, {
                urlFormat: "users/id/type/tag",
                fields: { "/tag": tag !== "All" ? tag : null },
            });

            if (tag === "All")
                a.dataset.default = "1";

            tagList.appendChild(a);
        };

        dropdown.refreshTags = () => {
            clearElement(tagList);

            if (dataSource.postTags != null) {
                addTagEntry({ tag: "All" });
                for (const tagInfo of dataSource.postTags || [])
                    addTagEntry(tagInfo);
            } else {
                const span = document.createElement("span");
                span.innerText = "Loading...";
                tagList.appendChild(span);

                addTagEntry({ tag: "All" });

                const currentTag = dataSource.currentTag;
                if (currentTag != null)
                    addTagEntry({ tag: currentTag });
            }

            tagList.appendChild(emptyMessage);
            dropdown.applyFilter();
        };

        dropdown.refreshTags();
        return dropdown;
    }

    function patchArtistUI(button) {
        const ui = findArtistUIWidget(button);
        if (!ui || ui.__artistTagFilterPatched)
            return;
        ui.__artistTagFilterPatched = true;

        ensureStyle();

        const origCreateDropdown = ui.tagDropdown.createDropdown;
        ui.tagDropdown.createDropdown = (args) => {
            const dropdown = origCreateDropdown.call(ui.tagDropdown, args);
            return upgradeDropdown(dropdown, ui);
        };

        const origOnVisibilityChanged = ui.tagDropdown.onvisibilitychanged;
        ui.tagDropdown.onvisibilitychanged = (opener) => {
            if (opener.visible) {
                origOnVisibilityChanged?.(opener);
                if (!window.ppixiv?.mobile)
                    opener.dropdown?.focusSearchInput?.();
            }
        };

        ui.tagDropdown.setButtonPopupHighlight();
    }

    function scanArtistButtons(root) {
        if (!root?.querySelectorAll)
            return;
        if (root.matches?.(".member-tags-button"))
            patchArtistUI(root);
        for (const button of root.querySelectorAll(".member-tags-button"))
            patchArtistUI(button);
    }

    function install() {
        ensureStyle();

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
