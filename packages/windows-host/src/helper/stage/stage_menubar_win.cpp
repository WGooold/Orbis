#include "stage_win_common.h"

#include <objbase.h>
#include <uiautomation.h>

#include <algorithm>
#include <cstring>
#include <cwctype>
#include <deque>
#include <vector>

namespace orbis_stage_win {

namespace {

// Resolves the top-level window corresponding to `requestedPid` or the active Stage primary window
HWND resolveMenuTargetHwnd(uint32_t requestedPid, uint32_t& outPid, std::string& outAppName) {
    outPid = 0;
    outAppName.clear();

    HWND primary = StageCoordinatorWin::instance().activePrimaryHwnd();
    if (primary && IsWindow(primary)) {
        DWORD pPid = 0;
        GetWindowThreadProcessId(primary, &pPid);
        if (requestedPid == 0 || requestedPid == pPid) {
            outPid = pPid;
            std::string exe;
            extractProcessAppNameAndPath(pPid, outAppName, exe);
            return primary;
        }
    }

    HWND secondary = StageCoordinatorWin::instance().activeSecondaryHwnd();
    if (secondary && IsWindow(secondary)) {
        DWORD sPid = 0;
        GetWindowThreadProcessId(secondary, &sPid);
        if (requestedPid == sPid) {
            outPid = sPid;
            std::string exe;
            extractProcessAppNameAndPath(sPid, outAppName, exe);
            return secondary;
        }
    }

    if (requestedPid > 0) {
        struct FindCtx {
            DWORD pid;
            HWND found = nullptr;
        } ctx{requestedPid, nullptr};
        EnumWindows(
            [](HWND hwnd, LPARAM lp) -> BOOL {
                auto* c = reinterpret_cast<FindCtx*>(lp);
                DWORD pid = 0;
                GetWindowThreadProcessId(hwnd, &pid);
                if (pid == c->pid && isStandardStageCandidateWindow(hwnd, true)) {
                    c->found = hwnd;
                    return FALSE;
                }
                return TRUE;
            },
            reinterpret_cast<LPARAM>(&ctx));
        if (ctx.found) {
            outPid = requestedPid;
            std::string exe;
            extractProcessAppNameAndPath(requestedPid, outAppName, exe);
            return ctx.found;
        }
    }
    return nullptr;
}

void splitWin32MenuText(const std::wstring& raw, std::string& outTitle, std::string& outShortcut) {
    outTitle.clear();
    outShortcut.clear();
    std::wstring labelPart = raw;
    const size_t tabPos = raw.find(L'\t');
    if (tabPos != std::wstring::npos) {
        labelPart = raw.substr(0, tabPos);
        outShortcut = stageWideToUtf8(raw.substr(tabPos + 1));
    }

    // Strip Win32 `&` mnemonic underlines (including `(&F)` suffix or `&File` prefix), preserving `&&` -> `&`
    std::wstring clean;
    clean.reserve(labelPart.size());
    for (size_t i = 0; i < labelPart.size(); ++i) {
        // Strip CJK parenthesized access keys like "文件(&F)"
        if (i + 3 < labelPart.size() &&
            labelPart[i] == L'(' && labelPart[i + 1] == L'&' &&
            std::iswalnum(labelPart[i + 2]) && labelPart[i + 3] == L')') {
            i += 3;
            continue;
        }
        if (labelPart[i] == L'&') {
            if (i + 1 < labelPart.size() && labelPart[i + 1] == L'&') {
                clean.push_back(L'&');
                ++i;
            }
            continue;
        }
        clean.push_back(labelPart[i]);
    }
    // Trim trailing spaces
    while (!clean.empty() && clean.back() == L' ') clean.pop_back();
    outTitle = stageWideToUtf8(clean);
}

bool readClassicMenuNode(
    HWND ownerHwnd,
    HMENU hMenu,
    int pos,
    const std::vector<int>& path,
    const std::string& parentCrumb,
    StageMenuItemInfo& outItem,
    HMENU& outSubMenu,
    UINT& outCmdId) {
    outSubMenu = nullptr;
    outCmdId = 0;

    MENUITEMINFOW mii{};
    mii.cbSize = sizeof(mii);
    mii.fMask = MIIM_FTYPE | MIIM_STATE | MIIM_ID | MIIM_SUBMENU | MIIM_STRING;
    wchar_t textBuf[256]{};
    mii.dwTypeData = textBuf;
    mii.cch = 255;

    if (!GetMenuItemInfoW(hMenu, static_cast<UINT>(pos), TRUE, &mii)) {
        return false;
    }

    outItem = StageMenuItemInfo{};
    outItem.menuPath = path;

    if ((mii.fType & MFT_SEPARATOR) != 0) {
        outItem.isSeparator = true;
        outItem.enabled = false;
        outItem.hasSubmenu = false;
        return true;
    }

    std::wstring rawText(textBuf);
    if (rawText.empty()) {
        wchar_t fallbackBuf[256]{};
        if (GetMenuStringW(hMenu, static_cast<UINT>(pos), fallbackBuf, 255, MF_BYPOSITION) > 0) {
            rawText = fallbackBuf;
        }
    }

    splitWin32MenuText(rawText, outItem.title, outItem.shortcut);
    if (outItem.title.empty()) {
        return false;
    }

    outItem.enabled = (mii.fState & (MFS_DISABLED | MFS_GRAYED)) == 0;
    outItem.checked = (mii.fState & MFS_CHECKED) != 0;
    outItem.hasSubmenu = (mii.hSubMenu != nullptr);
    outItem.breadcrumb = parentCrumb.empty() ? outItem.title : (parentCrumb + " › " + outItem.title);
    computeStagePinyin(outItem.title + " " + outItem.breadcrumb, outItem.pinyinFull, outItem.pinyinInitials);

    outSubMenu = mii.hSubMenu;
    outCmdId = mii.wID;
    if (outSubMenu && ownerHwnd) {
        // Allow dynamic classic Win32 menus to populate before reading child count
        DWORD_PTR dummy = 0;
        SendMessageTimeoutW(
            ownerHwnd,
            WM_INITMENUPOPUP,
            reinterpret_cast<WPARAM>(outSubMenu),
            MAKELPARAM(pos, FALSE),
            SMTO_ABORTIFHUNG,
            60,
            &dummy);
    }
    return true;
}

void collectClassicMenuSearchRecursive(
    HWND hwnd,
    HMENU menu,
    const std::vector<int>& prefix,
    const std::string& crumb,
    const std::string& lowerQ,
    int depth,
    std::vector<StageMenuItemInfo>& out) {
    if (!menu || depth > 5 || out.size() >= 128) return;
    const int count = GetMenuItemCount(menu);
    for (int i = 0; i < count && out.size() < 128; ++i) {
        std::vector<int> path = prefix;
        path.push_back(i);
        StageMenuItemInfo item;
        HMENU sub = nullptr;
        UINT cmdId = 0;
        if (!readClassicMenuNode(hwnd, menu, i, path, crumb, item, sub, cmdId)) continue;
        if (item.isSeparator) continue;
        if (sub) {
            collectClassicMenuSearchRecursive(hwnd, sub, path, item.breadcrumb, lowerQ, depth + 1, out);
        } else {
            const bool match =
                stageToLowerAscii(item.title).find(lowerQ) != std::string::npos ||
                stageToLowerAscii(item.breadcrumb).find(lowerQ) != std::string::npos ||
                item.pinyinFull.find(lowerQ) != std::string::npos ||
                item.pinyinInitials.find(lowerQ) != std::string::npos;
            if (match) {
                out.push_back(std::move(item));
            }
        }
    }
}

// Bounded BFS for modern drawn UIA MenuBar (WPF, WinUI 3, Windows 11 Notepad, Qt)
IUIAutomationElement* findDrawnUiaMenuBar(IUIAutomation* uia, HWND hwnd) {
    if (!uia || !hwnd) return nullptr;
    IUIAutomationElement* root = nullptr;
    if (FAILED(uia->ElementFromHandle(hwnd, &root)) || !root) return nullptr;

    IUIAutomationTreeWalker* walker = nullptr;
    if (FAILED(uia->get_ControlViewWalker(&walker)) || !walker) {
        root->Release();
        return nullptr;
    }

    struct Node {
        IUIAutomationElement* el;
        CONTROLTYPEID parentType;
        int depth;
    };
    std::deque<Node> q;
    root->AddRef();
    q.push_back(Node{root, 0, 0});

    IUIAutomationElement* foundBar = nullptr;
    int visited = 0;

    while (!q.empty() && visited < 550 && !foundBar) {
        Node cur = q.front();
        q.pop_front();

        IUIAutomationElement* child = nullptr;
        if (SUCCEEDED(walker->GetFirstChildElement(cur.el, &child))) {
            while (child && visited < 550) {
                ++visited;
                CONTROLTYPEID ct = 0;
                child->get_CurrentControlType(&ct);
                if (ct == UIA_MenuBarControlTypeId && cur.parentType != UIA_TitleBarControlTypeId) {
                    BSTR autoId = nullptr;
                    child->get_CurrentAutomationId(&autoId);
                    const bool isSysMenu = autoId && _wcsicmp(autoId, L"SystemMenuBar") == 0;
                    if (autoId) SysFreeString(autoId);
                    if (!isSysMenu) {
                        child->AddRef();
                        foundBar = child;
                        break;
                    }
                }
                if (cur.depth + 1 < 6 && ct != UIA_DocumentControlTypeId) {
                    child->AddRef();
                    q.push_back(Node{child, ct, cur.depth + 1});
                }
                IUIAutomationElement* next = nullptr;
                walker->GetNextSiblingElement(child, &next);
                child->Release();
                child = next;
            }
            if (child) child->Release();
        }
        cur.el->Release();
    }

    for (auto& rem : q) {
        if (rem.el) rem.el->Release();
    }
    walker->Release();
    root->Release();
    return foundBar;
}

std::vector<IUIAutomationElement*> getUiaMenuChildren(IUIAutomation* uia, IUIAutomationElement* container) {
    std::vector<IUIAutomationElement*> out;
    if (!uia || !container) return out;
    IUIAutomationTreeWalker* walker = nullptr;
    if (FAILED(uia->get_ControlViewWalker(&walker)) || !walker) return out;

    IUIAutomationElement* child = nullptr;
    if (SUCCEEDED(walker->GetFirstChildElement(container, &child))) {
        while (child && out.size() < 128) {
            CONTROLTYPEID ct = 0;
            child->get_CurrentControlType(&ct);
            if (ct == UIA_MenuItemControlTypeId || ct == UIA_SeparatorControlTypeId) {
                child->AddRef();
                out.push_back(child);
            }
            IUIAutomationElement* next = nullptr;
            walker->GetNextSiblingElement(child, &next);
            child->Release();
            child = next;
        }
        if (child) child->Release();
    }
    walker->Release();
    return out;
}

StageMenuItemInfo buildUiaStageMenuItem(IUIAutomationElement* el, const std::vector<int>& path, const std::string& parentCrumb) {
    StageMenuItemInfo info{};
    info.menuPath = path;
    CONTROLTYPEID ct = 0;
    el->get_CurrentControlType(&ct);
    if (ct == UIA_SeparatorControlTypeId) {
        info.isSeparator = true;
        info.enabled = false;
        return info;
    }
    BSTR bName = nullptr;
    if (SUCCEEDED(el->get_CurrentName(&bName)) && bName) {
        splitWin32MenuText(bName, info.title, info.shortcut);
        SysFreeString(bName);
    }
    if (info.shortcut.empty()) {
        BSTR bAcc = nullptr;
        if (SUCCEEDED(el->get_CurrentAcceleratorKey(&bAcc)) && bAcc) {
            info.shortcut = stageWideToUtf8(bAcc);
            SysFreeString(bAcc);
        }
    }
    BOOL en = TRUE;
    if (SUCCEEDED(el->get_CurrentIsEnabled(&en))) {
        info.enabled = (en != FALSE);
    }

    IUIAutomationExpandCollapsePattern* exp = nullptr;
    if (SUCCEEDED(el->GetCurrentPatternAs(
            UIA_ExpandCollapsePatternId,
            __uuidof(IUIAutomationExpandCollapsePattern),
            reinterpret_cast<void**>(&exp))) &&
        exp) {
        ExpandCollapseState st = ExpandCollapseState_LeafNode;
        if (SUCCEEDED(exp->get_CurrentExpandCollapseState(&st)) && st != ExpandCollapseState_LeafNode) {
            info.hasSubmenu = true;
        }
        exp->Release();
    }

    IUIAutomationTogglePattern* tog = nullptr;
    if (SUCCEEDED(el->GetCurrentPatternAs(
            UIA_TogglePatternId,
            __uuidof(IUIAutomationTogglePattern),
            reinterpret_cast<void**>(&tog))) &&
        tog) {
        ToggleState ts = ToggleState_Off;
        if (SUCCEEDED(tog->get_CurrentToggleState(&ts)) && ts == ToggleState_On) {
            info.checked = true;
        }
        tog->Release();
    }

    info.breadcrumb = parentCrumb.empty() ? info.title : (parentCrumb + " › " + info.title);
    computeStagePinyin(info.title + " " + info.breadcrumb, info.pinyinFull, info.pinyinInitials);
    return info;
}

} // namespace

StageMenuListOutput queryStageMenuWin(
    uint32_t requestedPid,
    const std::vector<int>& parentPath,
    bool hasParentPath,
    const std::string& query) {
    StageMenuListOutput out{};
    out.parentPath = parentPath;
    out.hasParentPath = hasParentPath;

    HWND hwnd = resolveMenuTargetHwnd(requestedPid, out.pid, out.appName);
    if (!hwnd) {
        return out;
    }

    const std::string lowerQ = stageToLowerAscii(query);

    // Path 1: Zero-flicker Classic Win32 HMENU
    HMENU rootMenu = GetMenu(hwnd);
    if (rootMenu && GetMenuItemCount(rootMenu) > 0) {
        if (!lowerQ.empty()) {
            collectClassicMenuSearchRecursive(hwnd, rootMenu, {}, "", lowerQ, 0, out.items);
            return out;
        }

        HMENU curMenu = rootMenu;
        std::string crumb;
        for (size_t d = 0; d < parentPath.size(); ++d) {
            StageMenuItemInfo step;
            HMENU sub = nullptr;
            UINT cmdId = 0;
            std::vector<int> p(parentPath.begin(), parentPath.begin() + static_cast<ptrdiff_t>(d + 1));
            if (!readClassicMenuNode(hwnd, curMenu, parentPath[d], p, crumb, step, sub, cmdId) || !sub) {
                return out;
            }
            crumb = step.breadcrumb;
            curMenu = sub;
        }

        const int count = GetMenuItemCount(curMenu);
        for (int i = 0; i < count && out.items.size() < 200; ++i) {
            std::vector<int> p = parentPath;
            p.push_back(i);
            StageMenuItemInfo item;
            HMENU sub = nullptr;
            UINT cmdId = 0;
            if (readClassicMenuNode(hwnd, curMenu, i, p, crumb, item, sub, cmdId)) {
                out.items.push_back(std::move(item));
            }
        }
        return out;
    }

    // Path 2: Modern Self-Drawn UIA MenuBar (WinUI 3 / WPF / Qt)
    const HRESULT comHr = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    IUIAutomation* uia = nullptr;
    if (SUCCEEDED(CoCreateInstance(
            __uuidof(CUIAutomation),
            nullptr,
            CLSCTX_INPROC_SERVER,
            __uuidof(IUIAutomation),
            reinterpret_cast<void**>(&uia))) &&
        uia) {
        if (IUIAutomationElement* bar = findDrawnUiaMenuBar(uia, hwnd)) {
            if (parentPath.empty()) {
                auto topEls = getUiaMenuChildren(uia, bar);
                for (size_t i = 0; i < topEls.size(); ++i) {
                    StageMenuItemInfo item = buildUiaStageMenuItem(topEls[i], {static_cast<int>(i)}, "");
                    topEls[i]->Release();
                    if (item.isSeparator || !item.title.empty()) {
                        if (lowerQ.empty() ||
                            stageToLowerAscii(item.title).find(lowerQ) != std::string::npos ||
                            item.pinyinFull.find(lowerQ) != std::string::npos ||
                            item.pinyinInitials.find(lowerQ) != std::string::npos) {
                            out.items.push_back(std::move(item));
                        }
                    }
                }
            }
            bar->Release();
        }
        uia->Release();
    }
    if (SUCCEEDED(comHr)) CoUninitialize();
    return out;
}

StageMenuInvokeOutput invokeStageMenuWin(uint32_t requestedPid, const std::vector<int>& menuPath) {
    StageMenuInvokeOutput out{};
    if (menuPath.empty()) {
        out.error = "empty_menu_path";
        return out;
    }

    uint32_t pid = 0;
    std::string appName;
    HWND hwnd = resolveMenuTargetHwnd(requestedPid, pid, appName);
    if (!hwnd) {
        out.error = "menu_target_window_not_found";
        return out;
    }

    HMENU curMenu = GetMenu(hwnd);
    if (curMenu && GetMenuItemCount(curMenu) > 0) {
        std::string crumb;
        for (size_t d = 0; d < menuPath.size(); ++d) {
            std::vector<int> prefix(menuPath.begin(), menuPath.begin() + static_cast<ptrdiff_t>(d + 1));
            StageMenuItemInfo item;
            HMENU sub = nullptr;
            UINT cmdId = 0;
            if (!readClassicMenuNode(hwnd, curMenu, menuPath[d], prefix, crumb, item, sub, cmdId)) {
                out.error = "menu_item_not_found";
                return out;
            }
            if (d + 1 == menuPath.size()) {
                if (!item.enabled || item.isSeparator || sub != nullptr) {
                    out.error = "menu_item_not_invokable";
                    return out;
                }
                PostMessageW(hwnd, WM_COMMAND, MAKEWPARAM(cmdId, 0), 0);
                out.ok = true;
                out.triggeredTitle = item.title;
                return out;
            }
            if (!sub) {
                out.error = "menu_submenu_missing";
                return out;
            }
            crumb = item.breadcrumb;
            curMenu = sub;
        }
    }

    // Fallback: UIA MenuBar top-level / submenu invoke
    const HRESULT comHr = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    IUIAutomation* uia = nullptr;
    if (SUCCEEDED(CoCreateInstance(
            __uuidof(CUIAutomation),
            nullptr,
            CLSCTX_INPROC_SERVER,
            __uuidof(IUIAutomation),
            reinterpret_cast<void**>(&uia))) &&
        uia) {
        if (IUIAutomationElement* bar = findDrawnUiaMenuBar(uia, hwnd)) {
            auto topEls = getUiaMenuChildren(uia, bar);
            const int topIdx = menuPath[0];
            if (topIdx >= 0 && static_cast<size_t>(topIdx) < topEls.size()) {
                IUIAutomationElement* target = topEls[static_cast<size_t>(topIdx)];
                StageMenuItemInfo info = buildUiaStageMenuItem(target, {topIdx}, "");
                IUIAutomationInvokePattern* inv = nullptr;
                if (SUCCEEDED(target->GetCurrentPatternAs(
                        UIA_InvokePatternId,
                        __uuidof(IUIAutomationInvokePattern),
                        reinterpret_cast<void**>(&inv))) &&
                    inv) {
                    if (SUCCEEDED(inv->Invoke())) {
                        out.ok = true;
                        out.triggeredTitle = info.title;
                    }
                    inv->Release();
                } else {
                    IUIAutomationExpandCollapsePattern* exp = nullptr;
                    if (SUCCEEDED(target->GetCurrentPatternAs(
                            UIA_ExpandCollapsePatternId,
                            __uuidof(IUIAutomationExpandCollapsePattern),
                            reinterpret_cast<void**>(&exp))) &&
                        exp) {
                        if (SUCCEEDED(exp->Expand())) {
                            out.ok = true;
                            out.triggeredTitle = info.title;
                        }
                        exp->Release();
                    }
                }
            }
            for (auto* el : topEls) el->Release();
            bar->Release();
        }
        uia->Release();
    }
    if (SUCCEEDED(comHr)) CoUninitialize();

    if (!out.ok && out.error.empty()) {
        out.error = "menu_invoke_failed";
    }
    return out;
}

} // namespace orbis_stage_win
