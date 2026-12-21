// ==UserScript==
// @name        ppixiv - Tag Search Fixes
// @author      Katzenwerfer
// @namespace   katzenwerfer-ppixiv
// @version     1.3.0
// @description Companion fix for upstream ppixiv: safely clear recent tag searches, delete tag folders, add tag sections, and fix saved tag drag-handle reordering.
// @match       https://www.pixiv.net/*
// @run-at      document-start
// @grant       none
// ==/UserScript==

(() => {
    if(window.top !== window.self)
        return;

    const nativeCreateElement = document.createElement.bind(document);
    const STYLE_ID = "ppixiv-tag-search-fixes-style";

    function ensureDragHandleStyles()
    {
        if(document.getElementById(STYLE_ID) != null)
            return;

        let parent = document.head || document.documentElement;
        if(!parent)
            return;

        let style = typeof document.realCreateElement === "function"
            ? document.realCreateElement("style")
            : nativeCreateElement("style");
        style.id = STYLE_ID;
        style.textContent = ".search-history.input-dropdown.editing .drag-handle { touch-action: none; }";
        parent.appendChild(style);
    }

    function patchDropdownDragger(dropdown)
    {
        let dragger = dropdown?.dragger;
        if(!dragger || dragger._ppixivDragFixPatched)
            return;

        dragger._ppixivDragFixPatched = true;
        dragger.deferredStart = () => false;

        const origConfirmDrag = dragger.confirmDrag;
        dragger.confirmDrag = (args) => {
            if(args?.event?.button !== 0)
                return false;

            return origConfirmDrag ? origConfirmDrag.call(dragger, args) : true;
        };

        const origOnDragStart = dragger.ondragstart;
        dragger.ondragstart = (args) => {
            let target = args?.event?.target;
            let entry = target instanceof Element
                ? target.closest(".drag-handle")?.closest(".entry")
                : null;
            if(entry == null)
                return false;

            return origOnDragStart ? origOnDragStart.call(dragger, args) : true;
        };
    }

    function getRecentTags(ppixiv)
    {
        return (ppixiv.settings.get("recent-tag-searches") || []).filter((x) => x != null);
    }

    function findConfirmPrompt(dropdown)
    {
        if(typeof dropdown?.ancestors !== "function")
            return null;

        for(let ancestor of dropdown.ancestors())
        {
            if(typeof ancestor?.confirmPrompt === "function")
                return ancestor;
        }

        return null;
    }

    function findGroupRange(recentTags, groupName)
    {
        let startIdx = -1;
        if(groupName == null)
        {
            startIdx = 0;
        }
        else
        {
            for(let idx = 0; idx < recentTags.length; ++idx)
            {
                let item = recentTags[idx];
                if(item != null && typeof item === "object" && item.type === "section" && item.name === groupName)
                {
                    startIdx = idx;
                    break;
                }
            }
        }

        if(startIdx === -1)
            return [-1, -1];

        let scanStart = groupName == null ? startIdx : startIdx + 1;
        for(let idx = scanStart; idx < recentTags.length; ++idx)
        {
            let item = recentTags[idx];
            if(item != null && typeof item === "object" && item.type === "section")
                return [startIdx, idx];
        }

        return [startIdx, recentTags.length];
    }

    async function handleCreateSection(e, createSectionButton)
    {
        let dropdownElement = createSectionButton.closest(".search-history.input-dropdown");
        let dropdown = dropdownElement?.widget;
        if(!dropdown?.textPrompt)
            return;

        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();

        let label = await dropdown.textPrompt({ title: "Group name:" });
        if(label == null)
            return;

        label = label.trim();
        if(label === "")
            return;

        let ppixiv = window.ppixiv;
        if(!ppixiv?.settings)
            return;

        let recentTags = getRecentTags(ppixiv);
        if(findGroupRange(recentTags, label)[0] !== -1)
        {
            ppixiv.message?.show(`Group "${label}" already exists`);
            return;
        }

        recentTags.push({ type: "section", name: label });
        ppixiv.settings.set("recent-tag-searches", recentTags);
        window.dispatchEvent(new Event("recent-tag-searches-changed"));

        if(typeof dropdown._populateDropdown === "function")
            await dropdown._populateDropdown();

        let newSection = dropdown._getSectionHeaderForGroup?.(label);
        if(newSection != null)
            dropdown._scrollEntryIntoView?.(newSection);
    }

    async function handleDeleteSection(e, deleteButton, tagSection, ppixiv)
    {
        let hasGroupName = "groupName" in tagSection;
        let isRecents = tagSection.classList.contains("recents");
        let groupName = hasGroupName
            ? tagSection.groupName
            : (isRecents ? null : tagSection.dataset.group);
        if(!hasGroupName && !isRecents && groupName == null)
            return;

        let recentTags = getRecentTags(ppixiv);
        let [startIdx, endIdx] = findGroupRange(recentTags, groupName);
        let count = startIdx === -1 ? 0 : endIdx - startIdx;
        let tagCount = groupName == null ? count : count - 1;

        let confirmHost = null;
        if(tagCount > 0)
        {
            let dropdown = deleteButton.closest(".search-history.input-dropdown")?.widget;
            confirmHost = findConfirmPrompt(dropdown);
            if(!confirmHost)
                return;
        }

        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();

        if(startIdx === -1 || count === 0)
            return;

        if(tagCount > 0)
        {
            let header, text = null;
            if(groupName == null)
                header = `Clear ${tagCount} recent ${tagCount === 1 ? "search" : "searches"}?`;
            else
            {
                header = "Delete tag group";
                text = `This group contains ${tagCount} ${tagCount === 1 ? "tag" : "tags"}.\n\nDelete this group and all tags inside it?  This can't be undone.`;
            }

            let result = await confirmHost.confirmPrompt({ header, text });
            if(!result)
                return;

            recentTags = getRecentTags(ppixiv);
            [startIdx, endIdx] = findGroupRange(recentTags, groupName);
            if(startIdx === -1)
                return;
            count = endIdx - startIdx;
            if(count === 0)
                return;
        }

        recentTags.splice(startIdx, count);
        ppixiv.settings.set("recent-tag-searches", recentTags);
        window.dispatchEvent(new Event("recent-tag-searches-changed"));

        if(groupName == null)
            ppixiv.message?.show("Recent searches cleared");
        else
            ppixiv.message?.show(`Group "${groupName}" deleted`);
    }

    function onDocumentClick(e)
    {
        if(!(e.target instanceof Element))
            return;

        let ppixiv = window.ppixiv;
        if(!ppixiv?.settings)
            return;

        let createSectionButton = e.target.closest(".search-history.input-dropdown.editing .create-section-button");
        if(createSectionButton != null)
        {
            handleCreateSection(e, createSectionButton);
            return;
        }

        let deleteButton = e.target.closest(".search-history.input-dropdown.editing .tag-section .delete-entry");
        if(deleteButton == null)
            return;

        if(e.target.closest(".entry") != null)
            return;

        let tagSection = deleteButton.closest(".tag-section");
        if(tagSection == null ||
           tagSection.classList.contains("autocomplete") ||
           tagSection.classList.contains("create-section-button"))
            return;

        handleDeleteSection(e, deleteButton, tagSection, ppixiv);
    }

    function onDocumentDragStart(e)
    {
        if(!(e.target instanceof Element))
            return;

        if(e.target.closest(".search-history.input-dropdown.editing") != null)
            e.preventDefault();
    }

    function onDocumentPointerDown(e)
    {
        if(!(e.target instanceof Element))
            return;

        let dropdownEl = e.target.closest(".search-history.input-dropdown.editing");
        if(dropdownEl == null)
            return;

        ensureDragHandleStyles();
        patchDropdownDragger(dropdownEl.widget);
    }

    if(document.readyState === "loading")
        document.addEventListener("DOMContentLoaded", ensureDragHandleStyles, { once: true });
    else
        ensureDragHandleStyles();

    window.addEventListener("click", onDocumentClick, true);
    window.addEventListener("dragstart", onDocumentDragStart, true);
    window.addEventListener("pointerdown", onDocumentPointerDown, true);
})();
