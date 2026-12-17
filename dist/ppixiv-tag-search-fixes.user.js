// ==UserScript==
// @name        ppixiv - Tag Search Fixes
// @author      Katzenwerfer
// @namespace   katzenwerfer-ppixiv
// @version     1.1.0
// @description Companion fix for upstream ppixiv: safely clear recent tag searches, delete tag folders, and add tag sections.
// @match       https://www.pixiv.net/*
// @run-at      document-start
// @grant       none
// ==/UserScript==

(() => {
    if(window.top !== window.self)
        return;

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

        let recentTags = (ppixiv.settings.get("recent-tag-searches") || []).filter((x) => x != null);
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

        let isRecents = tagSection.classList.contains("recents");
        let groupName = isRecents ? null : tagSection.dataset.group;
        if(!isRecents && groupName == null)
            return;

        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();

        let recentTags = (ppixiv.settings.get("recent-tag-searches") || []).filter((x) => x != null);
        let [startIdx, endIdx] = findGroupRange(recentTags, groupName);
        if(startIdx === -1)
            return;

        let count = endIdx - startIdx;
        if(count === 0)
            return;

        let tagCount = groupName == null ? count : count - 1;
        if(tagCount > 0)
        {
            let promptText = groupName == null
                ? `Clear ${tagCount} recent ${tagCount === 1 ? "search" : "searches"}?`
                : `Delete tag group "${groupName}"?\n\nThis group contains ${tagCount} ${tagCount === 1 ? "tag" : "tags"}. This can't be undone.`;

            if(!window.confirm(promptText))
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

    window.addEventListener("click", onDocumentClick, true);
})();
