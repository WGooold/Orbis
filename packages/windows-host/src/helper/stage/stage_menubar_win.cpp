#include "stage_win_common.h"

#include <objbase.h>
#include <uiautomation.h>

#include <algorithm>
#include <atomic>
#include <cstring>
#include <cwctype>
#include <deque>
#include <vector>

#ifndef VK_OEM_PLUS
#define VK_OEM_PLUS 0xBB
#endif
#ifndef VK_OEM_COMMA
#define VK_OEM_COMMA 0xBC
#endif
#ifndef VK_OEM_MINUS
#define VK_OEM_MINUS 0xBD
#endif
#ifndef VK_OEM_2
#define VK_OEM_2 0xBF
#endif
#ifndef VK_OEM_3
#define VK_OEM_3 0xC0
#endif

namespace orbis_stage_win {

namespace {

// Resolves the top-level window corresponding to `requestedPid` or the active Stage primary window
HWND resolveMenuTargetHwnd(
    uint32_t requestedPid,
    uint32_t& outPid,
    std::string& outAppName,
    std::string& outExePath) {
    outPid = 0;
    outAppName.clear();
    outExePath.clear();

    HWND primary = StageCoordinatorWin::instance().activePrimaryHwnd();
    if (primary && IsWindow(primary)) {
        DWORD rawPid = 0;
        GetWindowThreadProcessId(primary, &rawPid);
        uint32_t effPid = 0;
        std::string appName;
        std::string exe;
        resolveEffectiveWindowProcess(primary, effPid, appName, exe);
        if (requestedPid == 0 || requestedPid == effPid || requestedPid == rawPid) {
            outPid = effPid ? effPid : rawPid;
            outAppName = std::move(appName);
            outExePath = std::move(exe);
            return primary;
        }
    }

    HWND secondary = StageCoordinatorWin::instance().activeSecondaryHwnd();
    if (secondary && IsWindow(secondary)) {
        DWORD rawPid = 0;
        GetWindowThreadProcessId(secondary, &rawPid);
        uint32_t effPid = 0;
        std::string appName;
        std::string exe;
        resolveEffectiveWindowProcess(secondary, effPid, appName, exe);
        if (requestedPid == effPid || requestedPid == rawPid) {
            outPid = effPid ? effPid : rawPid;
            outAppName = std::move(appName);
            outExePath = std::move(exe);
            return secondary;
        }
    }

    if (requestedPid > 0) {
        struct FindCtx {
            DWORD pid;
            HWND found = nullptr;
            uint32_t effPid = 0;
            std::string appName;
            std::string exePath;
        } ctx{requestedPid, nullptr, 0, {}, {}};
        EnumWindows(
            [](HWND hwnd, LPARAM lp) -> BOOL {
                auto* c = reinterpret_cast<FindCtx*>(lp);
                if (!isStandardStageCandidateWindow(hwnd, true)) {
                    return TRUE;
                }
                DWORD rawPid = 0;
                GetWindowThreadProcessId(hwnd, &rawPid);
                uint32_t effPid = 0;
                std::string appName;
                std::string exe;
                resolveEffectiveWindowProcess(hwnd, effPid, appName, exe);
                if (rawPid == c->pid || effPid == c->pid) {
                    c->found = hwnd;
                    c->effPid = effPid ? effPid : rawPid;
                    c->appName = std::move(appName);
                    c->exePath = std::move(exe);
                    return FALSE;
                }
                return TRUE;
            },
            reinterpret_cast<LPARAM>(&ctx));
        if (ctx.found) {
            outPid = ctx.effPid;
            outAppName = std::move(ctx.appName);
            outExePath = std::move(ctx.exePath);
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
    while (!clean.empty() && clean.back() == L' ') {
        clean.pop_back();
    }
    outTitle = stageWideToUtf8(clean);
}

bool hasReadableClassicMenuRoot(HMENU rootMenu) {
    if (!rootMenu) {
        return false;
    }
    const int count = GetMenuItemCount(rootMenu);
    if (count <= 0) {
        return false;
    }
    const int limit = std::min(count, 32);
    for (int i = 0; i < limit; ++i) {
        MENUITEMINFOW mii{};
        mii.cbSize = sizeof(mii);
        mii.fMask = MIIM_FTYPE | MIIM_STRING;
        wchar_t textBuf[256]{};
        mii.dwTypeData = textBuf;
        mii.cch = 255;
        if (!GetMenuItemInfoW(rootMenu, static_cast<UINT>(i), TRUE, &mii)) {
            continue;
        }
        if ((mii.fType & MFT_SEPARATOR) != 0) {
            continue;
        }
        std::wstring rawText(textBuf);
        if (rawText.empty()) {
            wchar_t fallbackBuf[256]{};
            if (GetMenuStringW(rootMenu, static_cast<UINT>(i), fallbackBuf, 255, MF_BYPOSITION) > 0) {
                rawText = fallbackBuf;
            }
        }
        std::string title;
        std::string shortcut;
        splitWin32MenuText(rawText, title, shortcut);
        if (!title.empty()) {
            return true;
        }
    }
    return false;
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
    if (!menu || depth > 5 || out.size() >= 128) {
        return;
    }
    const int count = GetMenuItemCount(menu);
    for (int i = 0; i < count && out.size() < 128; ++i) {
        std::vector<int> path = prefix;
        path.push_back(i);
        StageMenuItemInfo item;
        HMENU sub = nullptr;
        UINT cmdId = 0;
        if (!readClassicMenuNode(hwnd, menu, i, path, crumb, item, sub, cmdId)) {
            continue;
        }
        if (item.isSeparator) {
            continue;
        }
        if (sub) {
            collectClassicMenuSearchRecursive(hwnd, sub, path, item.breadcrumb, lowerQ, depth + 1, out);
        } else {
            const bool match =
                stageToLowerAscii(item.title).find(lowerQ) != std::string::npos ||
                stageToLowerAscii(item.breadcrumb).find(lowerQ) != std::string::npos ||
                (!item.shortcut.empty() && stageToLowerAscii(item.shortcut).find(lowerQ) != std::string::npos) ||
                item.pinyinFull.find(lowerQ) != std::string::npos ||
                item.pinyinInitials.find(lowerQ) != std::string::npos;
            if (match) {
                out.push_back(std::move(item));
            }
        }
    }
}

bool isSystemWindowMenuLabel(const std::string& rawLabel) {
    const std::string low = stageToLowerAscii(rawLabel);
    return low.empty() ||
        low == "system" ||
        rawLabel == "系统" ||
        rawLabel == "系統" ||
        rawLabel == "시스템" ||
        rawLabel == "システム";
}

std::string readUiaMenuItemCleanTitle(IUIAutomationTreeWalker* walker, IUIAutomationElement* itemEl) {
    if (!itemEl) {
        return {};
    }
    std::string title;
    std::string shortcut;
    BSTR bName = nullptr;
    if (SUCCEEDED(itemEl->get_CurrentName(&bName)) && bName) {
        splitWin32MenuText(bName, title, shortcut);
        SysFreeString(bName);
    }
    if (!title.empty() || !walker) {
        return title;
    }
    IUIAutomationElement* ch = nullptr;
    if (SUCCEEDED(walker->GetFirstChildElement(itemEl, &ch))) {
        int idx = 0;
        while (ch && idx < 6) {
            ++idx;
            CONTROLTYPEID cct = 0;
            ch->get_CurrentControlType(&cct);
            if (cct == UIA_TextControlTypeId) {
                BSTR tb = nullptr;
                if (SUCCEEDED(ch->get_CurrentName(&tb)) && tb && tb[0] != L'\0') {
                    splitWin32MenuText(tb, title, shortcut);
                }
                if (tb) {
                    SysFreeString(tb);
                }
                if (!title.empty()) {
                    ch->Release();
                    break;
                }
            }
            IUIAutomationElement* next = nullptr;
            walker->GetNextSiblingElement(ch, &next);
            ch->Release();
            ch = next;
        }
        if (ch) {
            ch->Release();
        }
    }
    return title;
}

// Distinguishes real app menu bars (including custom-titlebar WinUI 3 / WPF / Qt menu bars)
// from Win32's top-left NonClient `SystemMenuBar` and empty placeholder MenuBar containers.
bool isValidNonSystemUiaMenuBar(
    IUIAutomationTreeWalker* walker,
    IUIAutomationElement* candidate,
    CONTROLTYPEID parentType) {
    if (!walker || !candidate) {
        return false;
    }

    BSTR autoId = nullptr;
    candidate->get_CurrentAutomationId(&autoId);
    const bool isExplicitSysBar = autoId && _wcsicmp(autoId, L"SystemMenuBar") == 0;
    if (autoId) {
        SysFreeString(autoId);
    }
    if (isExplicitSysBar) {
        return false;
    }

    std::string barTitle;
    std::string unusedShortcut;
    BSTR barName = nullptr;
    if (SUCCEEDED(candidate->get_CurrentName(&barName)) && barName) {
        splitWin32MenuText(barName, barTitle, unusedShortcut);
        SysFreeString(barName);
    }

    int validItemCount = 0;
    std::wstring firstItemAutoId;
    std::string firstItemTitle;

    IUIAutomationElement* sub = nullptr;
    if (SUCCEEDED(walker->GetFirstChildElement(candidate, &sub))) {
        int scanned = 0;
        while (sub && scanned < 64) {
            ++scanned;
            CONTROLTYPEID sct = 0;
            sub->get_CurrentControlType(&sct);
            if (sct == UIA_MenuItemControlTypeId) {
                const std::string itemTitle = readUiaMenuItemCleanTitle(walker, sub);
                if (!itemTitle.empty()) {
                    if (validItemCount == 0) {
                        firstItemTitle = itemTitle;
                        BSTR subAuto = nullptr;
                        if (SUCCEEDED(sub->get_CurrentAutomationId(&subAuto)) && subAuto) {
                            firstItemAutoId = subAuto;
                            SysFreeString(subAuto);
                        }
                    }
                    ++validItemCount;
                }
            }
            IUIAutomationElement* nextSub = nullptr;
            walker->GetNextSiblingElement(sub, &nextSub);
            sub->Release();
            sub = nextSub;
        }
        if (sub) {
            sub->Release();
        }
    }

    if (validItemCount <= 0) {
        return false;
    }

    if (validItemCount == 1) {
        const bool isSysItemAutoId =
            _wcsicmp(firstItemAutoId.c_str(), L"Item 1") == 0 ||
            _wcsicmp(firstItemAutoId.c_str(), L"SystemMenuItem") == 0;
        if (parentType == UIA_TitleBarControlTypeId &&
            (isSysItemAutoId || isSystemWindowMenuLabel(firstItemTitle) || isSystemWindowMenuLabel(barTitle))) {
            return false;
        }
        if (isSysItemAutoId && (isSystemWindowMenuLabel(firstItemTitle) || isSystemWindowMenuLabel(barTitle))) {
            return false;
        }
    }

    return true;
}

// Bounded BFS for modern drawn UIA MenuBar (WPF, WinUI 3, Windows 11 Notepad, Qt, including custom TitleBars).
// Deliberately skips `UIA_DocumentControlTypeId` so Chromium/Electron DOM accessibility trees stay untouched.
IUIAutomationElement* findDrawnUiaMenuBar(IUIAutomation* uia, HWND hwnd) {
    if (!uia || !hwnd) {
        return nullptr;
    }
    IUIAutomationElement* root = nullptr;
    if (FAILED(uia->ElementFromHandle(hwnd, &root)) || !root) {
        return nullptr;
    }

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

    while (!q.empty() && visited < 900 && !foundBar) {
        Node cur = q.front();
        q.pop_front();

        IUIAutomationElement* child = nullptr;
        if (SUCCEEDED(walker->GetFirstChildElement(cur.el, &child))) {
            while (child && visited < 900) {
                ++visited;
                CONTROLTYPEID ct = 0;
                child->get_CurrentControlType(&ct);
                if (ct == UIA_MenuBarControlTypeId || ct == UIA_MenuControlTypeId) {
                    if (isValidNonSystemUiaMenuBar(walker, child, cur.parentType)) {
                        child->AddRef();
                        foundBar = child;
                        break;
                    }
                }
                if (cur.depth + 1 < 9 && ct != UIA_DocumentControlTypeId) {
                    child->AddRef();
                    q.push_back(Node{child, ct, cur.depth + 1});
                }
                IUIAutomationElement* next = nullptr;
                walker->GetNextSiblingElement(child, &next);
                child->Release();
                child = next;
            }
            if (child) {
                child->Release();
            }
        }
        cur.el->Release();
    }

    for (auto& rem : q) {
        if (rem.el) {
            rem.el->Release();
        }
    }
    walker->Release();
    root->Release();
    return foundBar;
}

std::vector<IUIAutomationElement*> getUiaMenuChildren(IUIAutomation* uia, IUIAutomationElement* container) {
    std::vector<IUIAutomationElement*> out;
    if (!uia || !container) {
        return out;
    }
    IUIAutomationTreeWalker* walker = nullptr;
    if (FAILED(uia->get_ControlViewWalker(&walker)) || !walker) {
        return out;
    }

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
        if (child) {
            child->Release();
        }
    }
    walker->Release();
    return out;
}

StageMenuItemInfo buildUiaStageMenuItem(
    IUIAutomation* uia,
    IUIAutomationElement* el,
    const std::vector<int>& path,
    const std::string& parentCrumb) {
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
    // WinUI 3 MenuFlyoutItem often renders the shortcut as a secondary TextBlock child ("Ctrl+N")
    if (uia && (info.shortcut.empty() || info.title.empty())) {
        IUIAutomationTreeWalker* walker = nullptr;
        if (SUCCEEDED(uia->get_ControlViewWalker(&walker)) && walker) {
            IUIAutomationElement* ch = nullptr;
            if (SUCCEEDED(walker->GetFirstChildElement(el, &ch))) {
                int idx = 0;
                while (ch && idx < 6) {
                    ++idx;
                    CONTROLTYPEID cct = 0;
                    ch->get_CurrentControlType(&cct);
                    if (cct == UIA_TextControlTypeId) {
                        BSTR tb = nullptr;
                        if (SUCCEEDED(ch->get_CurrentName(&tb)) && tb && tb[0] != L'\0') {
                            const std::string txt = stageWideToUtf8(tb);
                            if (info.title.empty()) {
                                info.title = txt;
                            } else if (info.shortcut.empty() && txt != info.title &&
                                       (txt.find("Ctrl") != std::string::npos ||
                                        txt.find("Alt") != std::string::npos ||
                                        txt.find("Shift") != std::string::npos ||
                                        (txt.size() <= 6 && txt[0] == 'F'))) {
                                info.shortcut = txt;
                            }
                        }
                        if (tb) {
                            SysFreeString(tb);
                        }
                    }
                    IUIAutomationElement* next = nullptr;
                    walker->GetNextSiblingElement(ch, &next);
                    ch->Release();
                    ch = next;
                }
                if (ch) {
                    ch->Release();
                }
            }
            walker->Release();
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

bool hasReadableUiaTopItems(IUIAutomation* uia, const std::vector<IUIAutomationElement*>& els) {
    for (size_t i = 0; i < els.size(); ++i) {
        const StageMenuItemInfo info = buildUiaStageMenuItem(uia, els[i], {static_cast<int>(i)}, "");
        if (!info.isSeparator && !info.title.empty()) {
            return true;
        }
    }
    return false;
}

void releaseUiaElements(std::vector<IUIAutomationElement*>& els) {
    for (auto* el : els) {
        if (el) {
            el->Release();
        }
    }
    els.clear();
}

void collapseUiaMenuItemSafe(IUIAutomationElement* el) {
    if (!el) {
        return;
    }
    IUIAutomationExpandCollapsePattern* exp = nullptr;
    if (SUCCEEDED(el->GetCurrentPatternAs(
            UIA_ExpandCollapsePatternId,
            __uuidof(IUIAutomationExpandCollapsePattern),
            reinterpret_cast<void**>(&exp))) &&
        exp) {
        exp->Collapse();
        exp->Release();
    }
}

// Searches `searchRoot` (excluding `menuBarToSkip`) for the deepest visible opened `UIA_MenuControlTypeId` flyout
std::vector<IUIAutomationElement*> findOpenMenuFlyoutChildrenInRoot(
    IUIAutomation* uia,
    IUIAutomationElement* searchRoot,
    IUIAutomationElement* menuBarToSkip,
    const std::vector<IUIAutomationElement*>& prevFlyoutMenus) {
    std::vector<IUIAutomationElement*> bestChildren;
    if (!uia || !searchRoot) {
        return bestChildren;
    }

    IUIAutomationTreeWalker* walker = nullptr;
    if (FAILED(uia->get_ControlViewWalker(&walker)) || !walker) {
        return bestChildren;
    }

    struct QNode {
        IUIAutomationElement* el;
        int depth;
    };
    std::deque<QNode> q;
    searchRoot->AddRef();
    q.push_back(QNode{searchRoot, 0});

    int visited = 0;
    while (!q.empty() && visited < 450) {
        QNode cur = q.front();
        q.pop_front();

        IUIAutomationElement* child = nullptr;
        if (SUCCEEDED(walker->GetFirstChildElement(cur.el, &child))) {
            while (child && visited < 450) {
                ++visited;
                BOOL sameAsBar = FALSE;
                if (menuBarToSkip && SUCCEEDED(uia->CompareElements(child, menuBarToSkip, &sameAsBar)) && sameAsBar) {
                    IUIAutomationElement* next = nullptr;
                    walker->GetNextSiblingElement(child, &next);
                    child->Release();
                    child = next;
                    continue;
                }

                CONTROLTYPEID ct = 0;
                child->get_CurrentControlType(&ct);
                BOOL offscreen = FALSE;
                child->get_CurrentIsOffscreen(&offscreen);

                if (ct == UIA_MenuControlTypeId && !offscreen) {
                    bool alreadySeen = false;
                    for (auto* prev : prevFlyoutMenus) {
                        BOOL samePrev = FALSE;
                        if (prev && SUCCEEDED(uia->CompareElements(child, prev, &samePrev)) && samePrev) {
                            alreadySeen = true;
                            break;
                        }
                    }
                    if (!alreadySeen) {
                        auto cand = getUiaMenuChildren(uia, child);
                        if (!cand.empty()) {
                            releaseUiaElements(bestChildren);
                            bestChildren = std::move(cand);
                        }
                    }
                }

                if (cur.depth + 1 < 7 && ct != UIA_DocumentControlTypeId) {
                    child->AddRef();
                    q.push_back(QNode{child, cur.depth + 1});
                }

                IUIAutomationElement* next = nullptr;
                walker->GetNextSiblingElement(child, &next);
                child->Release();
                child = next;
            }
            if (child) {
                child->Release();
            }
        }
        cur.el->Release();
    }

    for (auto& rem : q) {
        if (rem.el) {
            rem.el->Release();
        }
    }
    walker->Release();
    return bestChildren;
}

// Expands `parentItem` and locates its materialized submenu items across:
// 1. Direct children / nested Menu under `parentItem` (WPF / Qt)
// 2. XAML PopupRoot inside `hwnd` (WinUI 3 XAML Islands / Win11 Notepad)
// 3. Top-level windowed popups belonging to `pid` (WinUI 3 WindowedPopup)
std::vector<IUIAutomationElement*> expandAndGetUiaSubmenuChildren(
    IUIAutomation* uia,
    HWND rootHwnd,
    uint32_t pid,
    IUIAutomationElement* menuBar,
    IUIAutomationElement* parentItem,
    std::vector<IUIAutomationElement*>& ioSeenFlyoutContainers) {
    if (!uia || !parentItem) {
        return {};
    }

    if (rootHwnd && GetForegroundWindow() != rootHwnd) {
        BringWindowToTop(rootHwnd);
        SetForegroundWindow(rootHwnd);
    }

    bool expanded = false;
    IUIAutomationExpandCollapsePattern* exp = nullptr;
    if (SUCCEEDED(parentItem->GetCurrentPatternAs(
            UIA_ExpandCollapsePatternId,
            __uuidof(IUIAutomationExpandCollapsePattern),
            reinterpret_cast<void**>(&exp))) &&
        exp) {
        if (SUCCEEDED(exp->Expand())) {
            expanded = true;
        }
        exp->Release();
    }
    if (!expanded) {
        IUIAutomationInvokePattern* inv = nullptr;
        if (SUCCEEDED(parentItem->GetCurrentPatternAs(
                UIA_InvokePatternId,
                __uuidof(IUIAutomationInvokePattern),
                reinterpret_cast<void**>(&inv))) &&
            inv) {
            if (SUCCEEDED(inv->Invoke())) {
                expanded = true;
            }
            inv->Release();
        }
    }

    for (int attempt = 0; attempt < 8; ++attempt) {
        if (attempt > 0) {
            IUIAutomationExpandCollapsePattern* retryExp = nullptr;
            if (SUCCEEDED(parentItem->GetCurrentPatternAs(
                    UIA_ExpandCollapsePatternId,
                    __uuidof(IUIAutomationExpandCollapsePattern),
                    reinterpret_cast<void**>(&retryExp))) &&
                retryExp) {
                ExpandCollapseState ecs = ExpandCollapseState_Expanded;
                if (SUCCEEDED(retryExp->get_CurrentExpandCollapseState(&ecs)) &&
                    ecs == ExpandCollapseState_Collapsed) {
                    retryExp->Expand();
                }
                retryExp->Release();
            }
        }
        Sleep(attempt == 0 ? 16 : 20);

        auto direct = getUiaMenuChildren(uia, parentItem);
        if (!direct.empty()) {
            return direct;
        }

        auto inItem = findOpenMenuFlyoutChildrenInRoot(uia, parentItem, menuBar, ioSeenFlyoutContainers);
        if (!inItem.empty()) {
            return inItem;
        }

        if (rootHwnd) {
            IUIAutomationElement* winRoot = nullptr;
            if (SUCCEEDED(uia->ElementFromHandle(rootHwnd, &winRoot)) && winRoot) {
                auto inWin = findOpenMenuFlyoutChildrenInRoot(uia, winRoot, menuBar, ioSeenFlyoutContainers);
                winRoot->Release();
                if (!inWin.empty()) {
                    return inWin;
                }
            }
        }

        if (pid > 0) {
            struct PopCtx {
                DWORD pid;
                HWND mainHwnd;
                std::vector<HWND> popups;
            } pctx{pid, rootHwnd, {}};
            EnumWindows(
                [](HWND w, LPARAM lp) -> BOOL {
                    auto* c = reinterpret_cast<PopCtx*>(lp);
                    if (w == c->mainHwnd || !IsWindowVisible(w)) {
                        return TRUE;
                    }
                    DWORD p = 0;
                    GetWindowThreadProcessId(w, &p);
                    if (p != c->pid) {
                        return TRUE;
                    }
                    const LONG_PTR style = GetWindowLongPtrW(w, GWL_STYLE);
                    const bool isPopupOrOwned = ((style & WS_POPUP) != 0) || (GetWindow(w, GW_OWNER) == c->mainHwnd);
                    if (isPopupOrOwned && !isStandardStageCandidateWindow(w, false)) {
                        c->popups.push_back(w);
                    }
                    return TRUE;
                },
                reinterpret_cast<LPARAM>(&pctx));

            for (HWND pop : pctx.popups) {
                IUIAutomationElement* popRoot = nullptr;
                if (SUCCEEDED(uia->ElementFromHandle(pop, &popRoot)) && popRoot) {
                    auto directPop = getUiaMenuChildren(uia, popRoot);
                    if (!directPop.empty()) {
                        popRoot->Release();
                        return directPop;
                    }
                    auto inPop = findOpenMenuFlyoutChildrenInRoot(uia, popRoot, menuBar, ioSeenFlyoutContainers);
                    popRoot->Release();
                    if (!inPop.empty()) {
                        return inPop;
                    }
                }
            }
        }
    }
    return {};
}

// ============================================================================
// Path 3: Zero-Flicker Standard Shortcut Command Menu (`ADR-0143`)
// ============================================================================

constexpr uint8_t kModNone = 0;
constexpr uint8_t kModCtrl = 1 << 0;
constexpr uint8_t kModShift = 1 << 1;
constexpr uint8_t kModAlt = 1 << 2;

enum class SyntheticProfileKind {
    Browser,
    CodeEditor,
    FileExplorer,
    Terminal,
    UniversalDesktop,
};

struct SyntheticMenuEntry {
    const char* zhTitle;
    const char* enTitle;
    const char* shortcut;
    uint8_t mods;
    WORD vk;
    bool isSeparator;
};

struct SyntheticMenuCategory {
    const char* zhTitle;
    const char* enTitle;
    const SyntheticMenuEntry* entries;
    size_t entryCount;
};

struct SyntheticMenuProfile {
    const SyntheticMenuCategory* categories;
    size_t categoryCount;
};

constexpr SyntheticMenuEntry kSep{nullptr, nullptr, nullptr, kModNone, 0, true};

// 1. Browser Family (Chrome, Edge, Firefox, Brave, Arc, Vivaldi, Opera, Chromium)
constexpr SyntheticMenuEntry kBrowserTabEntries[] = {
    {"新建标签页", "New Tab", "Ctrl+T", kModCtrl, 'T', false},
    {"恢复关闭的标签页", "Reopen Closed Tab", "Ctrl+Shift+T", kModCtrl | kModShift, 'T', false},
    {"关闭当前标签页", "Close Tab", "Ctrl+W", kModCtrl, 'W', false},
    kSep,
    {"下一个标签页", "Next Tab", "Ctrl+Tab", kModCtrl, VK_TAB, false},
    {"上一个标签页", "Previous Tab", "Ctrl+Shift+Tab", kModCtrl | kModShift, VK_TAB, false},
    kSep,
    {"新建窗口", "New Window", "Ctrl+N", kModCtrl, 'N', false},
    {"新建隐私窗口", "New Private Window", "Ctrl+Shift+N", kModCtrl | kModShift, 'N', false},
};

constexpr SyntheticMenuEntry kBrowserNavEntries[] = {
    {"定位地址栏", "Focus Address Bar", "Ctrl+L", kModCtrl, 'L', false},
    {"刷新页面", "Reload Page", "Ctrl+R", kModCtrl, 'R', false},
    {"强制刷新", "Hard Reload", "Ctrl+Shift+R", kModCtrl | kModShift, 'R', false},
    kSep,
    {"后退", "Back", "Alt+←", kModAlt, VK_LEFT, false},
    {"前进", "Forward", "Alt+→", kModAlt, VK_RIGHT, false},
};

constexpr SyntheticMenuEntry kBrowserPageEntries[] = {
    {"页内查找", "Find in Page", "Ctrl+F", kModCtrl, 'F', false},
    {"添加书签", "Bookmark This Tab", "Ctrl+D", kModCtrl, 'D', false},
    {"保存网页", "Save Page As", "Ctrl+S", kModCtrl, 'S', false},
    {"打印页面", "Print", "Ctrl+P", kModCtrl, 'P', false},
};

constexpr SyntheticMenuEntry kBrowserViewEntries[] = {
    {"放大页面", "Zoom In", "Ctrl++", kModCtrl, VK_OEM_PLUS, false},
    {"缩小页面", "Zoom Out", "Ctrl+-", kModCtrl, VK_OEM_MINUS, false},
    {"实际大小", "Actual Size", "Ctrl+0", kModCtrl, '0', false},
    {"切换全屏", "Toggle Full Screen", "F11", kModNone, VK_F11, false},
    kSep,
    {"历史记录", "History", "Ctrl+H", kModCtrl, 'H', false},
    {"下载内容", "Downloads", "Ctrl+J", kModCtrl, 'J', false},
    {"开发者工具", "Developer Tools", "F12", kModNone, VK_F12, false},
};

constexpr SyntheticMenuCategory kBrowserCategories[] = {
    {"标签页", "Tabs", kBrowserTabEntries, sizeof(kBrowserTabEntries) / sizeof(kBrowserTabEntries[0])},
    {"导航", "Navigation", kBrowserNavEntries, sizeof(kBrowserNavEntries) / sizeof(kBrowserNavEntries[0])},
    {"页面", "Page", kBrowserPageEntries, sizeof(kBrowserPageEntries) / sizeof(kBrowserPageEntries[0])},
    {"视图与工具", "View & Tools", kBrowserViewEntries, sizeof(kBrowserViewEntries) / sizeof(kBrowserViewEntries[0])},
};

// 2. Code Editor / Workbench Family (VS Code, Cursor, Antigravity, Windsurf, VSCodium, Zed)
constexpr SyntheticMenuEntry kEditorCmdEntries[] = {
    {"命令面板", "Command Palette", "Ctrl+Shift+P", kModCtrl | kModShift, 'P', false},
    {"快速打开文件", "Quick Open File", "Ctrl+P", kModCtrl, 'P', false},
    {"全局搜索", "Search in Files", "Ctrl+Shift+F", kModCtrl | kModShift, 'F', false},
    {"转到行", "Go to Line", "Ctrl+G", kModCtrl, 'G', false},
    kSep,
    {"切换终端", "Toggle Terminal", "Ctrl+`", kModCtrl, VK_OEM_3, false},
    {"切换侧边栏", "Toggle Sidebar", "Ctrl+B", kModCtrl, 'B', false},
    {"打开设置", "Open Settings", "Ctrl+,", kModCtrl, VK_OEM_COMMA, false},
};

constexpr SyntheticMenuEntry kEditorFileEntries[] = {
    {"新建文件", "New File", "Ctrl+N", kModCtrl, 'N', false},
    {"打开文件", "Open File", "Ctrl+O", kModCtrl, 'O', false},
    {"保存", "Save", "Ctrl+S", kModCtrl, 'S', false},
    {"另存为", "Save As", "Ctrl+Shift+S", kModCtrl | kModShift, 'S', false},
    kSep,
    {"关闭编辑器", "Close Editor", "Ctrl+W", kModCtrl, 'W', false},
    {"新建窗口", "New Window", "Ctrl+Shift+N", kModCtrl | kModShift, 'N', false},
};

constexpr SyntheticMenuEntry kEditorEditEntries[] = {
    {"撤销", "Undo", "Ctrl+Z", kModCtrl, 'Z', false},
    {"重做", "Redo", "Ctrl+Y", kModCtrl, 'Y', false},
    kSep,
    {"查找", "Find", "Ctrl+F", kModCtrl, 'F', false},
    {"替换", "Replace", "Ctrl+H", kModCtrl, 'H', false},
    {"切换行注释", "Toggle Line Comment", "Ctrl+/", kModCtrl, VK_OEM_2, false},
    kSep,
    {"剪切", "Cut", "Ctrl+X", kModCtrl, 'X', false},
    {"复制", "Copy", "Ctrl+C", kModCtrl, 'C', false},
    {"粘贴", "Paste", "Ctrl+V", kModCtrl, 'V', false},
    {"全选", "Select All", "Ctrl+A", kModCtrl, 'A', false},
};

constexpr SyntheticMenuEntry kEditorViewEntries[] = {
    {"放大界面", "Zoom In", "Ctrl++", kModCtrl, VK_OEM_PLUS, false},
    {"缩小界面", "Zoom Out", "Ctrl+-", kModCtrl, VK_OEM_MINUS, false},
    {"重置缩放", "Reset Zoom", "Ctrl+0", kModCtrl, '0', false},
    kSep,
    {"源代码管理", "Source Control", "Ctrl+Shift+G", kModCtrl | kModShift, 'G', false},
    {"问题面板", "Problems Panel", "Ctrl+Shift+M", kModCtrl | kModShift, 'M', false},
};

constexpr SyntheticMenuCategory kEditorCategories[] = {
    {"命令", "Commands", kEditorCmdEntries, sizeof(kEditorCmdEntries) / sizeof(kEditorCmdEntries[0])},
    {"文件", "File", kEditorFileEntries, sizeof(kEditorFileEntries) / sizeof(kEditorFileEntries[0])},
    {"编辑", "Edit", kEditorEditEntries, sizeof(kEditorEditEntries) / sizeof(kEditorEditEntries[0])},
    {"视图", "View", kEditorViewEntries, sizeof(kEditorViewEntries) / sizeof(kEditorViewEntries[0])},
};

// 3. Windows File Explorer (`CabinetWClass` / `ExploreWClass`)
constexpr SyntheticMenuEntry kExplorerFileEntries[] = {
    {"新建文件夹", "New Folder", "Ctrl+Shift+N", kModCtrl | kModShift, 'N', false},
    {"新建标签页", "New Tab", "Ctrl+T", kModCtrl, 'T', false},
    {"新建窗口", "New Window", "Ctrl+N", kModCtrl, 'N', false},
    {"关闭标签页", "Close Tab", "Ctrl+W", kModCtrl, 'W', false},
    kSep,
    {"重命名", "Rename", "F2", kModNone, VK_F2, false},
    {"查看属性", "Properties", "Alt+Enter", kModAlt, VK_RETURN, false},
};

constexpr SyntheticMenuEntry kExplorerEditEntries[] = {
    {"复制", "Copy", "Ctrl+C", kModCtrl, 'C', false},
    {"剪切", "Cut", "Ctrl+X", kModCtrl, 'X', false},
    {"粘贴", "Paste", "Ctrl+V", kModCtrl, 'V', false},
    {"全选", "Select All", "Ctrl+A", kModCtrl, 'A', false},
    kSep,
    {"撤销", "Undo", "Ctrl+Z", kModCtrl, 'Z', false},
    {"重做", "Redo", "Ctrl+Y", kModCtrl, 'Y', false},
};

constexpr SyntheticMenuEntry kExplorerNavEntries[] = {
    {"定位地址栏", "Focus Address Bar", "Ctrl+L", kModCtrl, 'L', false},
    {"搜索文件", "Search Files", "Ctrl+F", kModCtrl, 'F', false},
    {"刷新", "Refresh", "F5", kModNone, VK_F5, false},
    kSep,
    {"返回上一级", "Up One Level", "Alt+↑", kModAlt, VK_UP, false},
    {"后退", "Back", "Alt+←", kModAlt, VK_LEFT, false},
    {"前进", "Forward", "Alt+→", kModAlt, VK_RIGHT, false},
};

constexpr SyntheticMenuCategory kExplorerCategories[] = {
    {"文件", "File", kExplorerFileEntries, sizeof(kExplorerFileEntries) / sizeof(kExplorerFileEntries[0])},
    {"编辑", "Edit", kExplorerEditEntries, sizeof(kExplorerEditEntries) / sizeof(kExplorerEditEntries[0])},
    {"导航", "Navigation", kExplorerNavEntries, sizeof(kExplorerNavEntries) / sizeof(kExplorerNavEntries[0])},
};

// 4. Terminal Family (Windows Terminal, PowerShell, CMD, WezTerm, Alacritty)
constexpr SyntheticMenuEntry kTerminalTabEntries[] = {
    {"新建标签页", "New Tab", "Ctrl+Shift+T", kModCtrl | kModShift, 'T', false},
    {"关闭当前窗格", "Close Pane", "Ctrl+Shift+W", kModCtrl | kModShift, 'W', false},
    {"下一个标签页", "Next Tab", "Ctrl+Tab", kModCtrl, VK_TAB, false},
    {"上一个标签页", "Previous Tab", "Ctrl+Shift+Tab", kModCtrl | kModShift, VK_TAB, false},
    kSep,
    {"向右分屏", "Split Right", "Alt+Shift++", kModAlt | kModShift, VK_OEM_PLUS, false},
    {"向下分屏", "Split Down", "Alt+Shift+-", kModAlt | kModShift, VK_OEM_MINUS, false},
};

constexpr SyntheticMenuEntry kTerminalEditEntries[] = {
    {"复制选中内容", "Copy Selection", "Ctrl+Shift+C", kModCtrl | kModShift, 'C', false},
    {"粘贴文本", "Paste Text", "Ctrl+Shift+V", kModCtrl | kModShift, 'V', false},
    {"查找输出", "Find in Output", "Ctrl+Shift+F", kModCtrl | kModShift, 'F', false},
    kSep,
    {"放大字号", "Zoom In", "Ctrl++", kModCtrl, VK_OEM_PLUS, false},
    {"缩小字号", "Zoom Out", "Ctrl+-", kModCtrl, VK_OEM_MINUS, false},
    {"重置字号", "Reset Zoom", "Ctrl+0", kModCtrl, '0', false},
    {"打开设置", "Open Settings", "Ctrl+,", kModCtrl, VK_OEM_COMMA, false},
};

constexpr SyntheticMenuCategory kTerminalCategories[] = {
    {"标签与分屏", "Tabs & Panes", kTerminalTabEntries, sizeof(kTerminalTabEntries) / sizeof(kTerminalTabEntries[0])},
    {"编辑与视图", "Edit & View", kTerminalEditEntries, sizeof(kTerminalEditEntries) / sizeof(kTerminalEditEntries[0])},
};

// 5. Universal Desktop Fallback (Office Ribbon, PDF readers, IM clients, custom frameless apps)
constexpr SyntheticMenuEntry kUniversalEditEntries[] = {
    {"撤销", "Undo", "Ctrl+Z", kModCtrl, 'Z', false},
    {"重做", "Redo", "Ctrl+Y", kModCtrl, 'Y', false},
    kSep,
    {"剪切", "Cut", "Ctrl+X", kModCtrl, 'X', false},
    {"复制", "Copy", "Ctrl+C", kModCtrl, 'C', false},
    {"粘贴", "Paste", "Ctrl+V", kModCtrl, 'V', false},
    {"全选", "Select All", "Ctrl+A", kModCtrl, 'A', false},
    kSep,
    {"查找", "Find", "Ctrl+F", kModCtrl, 'F', false},
};

constexpr SyntheticMenuEntry kUniversalFileEntries[] = {
    {"新建", "New", "Ctrl+N", kModCtrl, 'N', false},
    {"打开", "Open", "Ctrl+O", kModCtrl, 'O', false},
    {"保存", "Save", "Ctrl+S", kModCtrl, 'S', false},
    {"打印", "Print", "Ctrl+P", kModCtrl, 'P', false},
    kSep,
    {"刷新", "Refresh", "F5", kModNone, VK_F5, false},
    {"关闭标签页", "Close Tab", "Ctrl+W", kModCtrl, 'W', false},
};

constexpr SyntheticMenuCategory kUniversalCategories[] = {
    {"编辑", "Edit", kUniversalEditEntries, sizeof(kUniversalEditEntries) / sizeof(kUniversalEditEntries[0])},
    {"文件与窗口", "File & Window", kUniversalFileEntries, sizeof(kUniversalFileEntries) / sizeof(kUniversalFileEntries[0])},
};

bool preferChineseSyntheticLabels() {
    const LANGID langId = GetUserDefaultUILanguage();
    return PRIMARYLANGID(langId) == LANG_CHINESE;
}

std::string extractLowerExeStem(const std::string& exePath, const std::string& appName) {
    std::string base = exePath;
    const size_t slashPos = base.find_last_of("\\/");
    if (slashPos != std::string::npos) {
        base = base.substr(slashPos + 1);
    }
    if (base.empty()) {
        base = appName;
    }
    std::string low = stageToLowerAscii(base);
    if (low.size() > 4 && low.compare(low.size() - 4, 4, ".exe") == 0) {
        low.erase(low.size() - 4);
    }
    return low;
}

SyntheticProfileKind classifySyntheticMenuProfile(
    HWND hwnd,
    const std::string& appName,
    const std::string& exePath) {
    wchar_t clsName[128]{};
    if (hwnd && IsWindow(hwnd)) {
        GetClassNameW(hwnd, clsName, 127);
    }
    if (_wcsicmp(clsName, L"CabinetWClass") == 0 || _wcsicmp(clsName, L"ExploreWClass") == 0) {
        return SyntheticProfileKind::FileExplorer;
    }
    if (_wcsicmp(clsName, L"CASCADIA_HOSTING_WINDOW_CLASS") == 0 ||
        _wcsicmp(clsName, L"ConsoleWindowClass") == 0) {
        return SyntheticProfileKind::Terminal;
    }

    const std::string stem = extractLowerExeStem(exePath, appName);
    if (stem == "explorer") {
        return SyntheticProfileKind::FileExplorer;
    }
    if (stem == "windowsterminal" || stem == "wt" || stem == "powershell" || stem == "pwsh" ||
        stem == "cmd" || stem == "wezterm-gui" || stem == "alacritty" || stem == "kitty" ||
        stem == "mintty") {
        return SyntheticProfileKind::Terminal;
    }
    if (stem == "chrome" || stem == "msedge" || stem == "firefox" || stem == "brave" ||
        stem == "arc" || stem == "vivaldi" || stem == "opera" || stem == "chromium" ||
        stem == "waterfox" || stem == "floorp" || stem == "zen" || stem == "thorium" ||
        stem == "librewolf") {
        return SyntheticProfileKind::Browser;
    }
    if (stem == "code" || stem == "code - insiders" || stem == "cursor" || stem == "antigravity" ||
        stem == "windsurf" || stem == "vscodium" || stem == "trae" || stem == "zed" ||
        stem == "sublime_text" || stem == "devenv" || stem == "idea64" || stem == "pycharm64" ||
        stem == "webstorm64" || stem == "goland64" || stem == "clion64" || stem == "rider64" ||
        stem == "rustrover64" || stem == "studio64") {
        return SyntheticProfileKind::CodeEditor;
    }
    return SyntheticProfileKind::UniversalDesktop;
}

SyntheticMenuProfile getSyntheticMenuProfile(SyntheticProfileKind kind) {
    switch (kind) {
        case SyntheticProfileKind::Browser:
            return {kBrowserCategories, sizeof(kBrowserCategories) / sizeof(kBrowserCategories[0])};
        case SyntheticProfileKind::CodeEditor:
            return {kEditorCategories, sizeof(kEditorCategories) / sizeof(kEditorCategories[0])};
        case SyntheticProfileKind::FileExplorer:
            return {kExplorerCategories, sizeof(kExplorerCategories) / sizeof(kExplorerCategories[0])};
        case SyntheticProfileKind::Terminal:
            return {kTerminalCategories, sizeof(kTerminalCategories) / sizeof(kTerminalCategories[0])};
        case SyntheticProfileKind::UniversalDesktop:
        default:
            return {kUniversalCategories, sizeof(kUniversalCategories) / sizeof(kUniversalCategories[0])};
    }
}

StageMenuItemInfo buildSyntheticEntryItem(
    const SyntheticMenuCategory& cat,
    const SyntheticMenuEntry& entry,
    int catIdx,
    int itemIdx,
    bool useZh) {
    StageMenuItemInfo item{};
    item.menuPath = {catIdx, itemIdx};
    if (entry.isSeparator) {
        item.isSeparator = true;
        item.enabled = false;
        item.hasSubmenu = false;
        return item;
    }
    const std::string catLabel = useZh ? cat.zhTitle : cat.enTitle;
    item.title = useZh ? entry.zhTitle : entry.enTitle;
    item.enabled = true;
    item.hasSubmenu = false;
    item.shortcut = entry.shortcut ? entry.shortcut : "";
    item.breadcrumb = catLabel + " › " + item.title;
    const std::string zhIndexText = std::string(cat.zhTitle) + " " + std::string(entry.zhTitle);
    computeStagePinyin(zhIndexText, item.pinyinFull, item.pinyinInitials);
    return item;
}

bool syntheticEntryMatchesQuery(
    const SyntheticMenuCategory& cat,
    const SyntheticMenuEntry& entry,
    const StageMenuItemInfo& built,
    const std::string& lowerQ) {
    if (lowerQ.empty()) {
        return true;
    }
    if (stageToLowerAscii(built.title).find(lowerQ) != std::string::npos ||
        stageToLowerAscii(built.breadcrumb).find(lowerQ) != std::string::npos ||
        (!built.shortcut.empty() && stageToLowerAscii(built.shortcut).find(lowerQ) != std::string::npos) ||
        built.pinyinFull.find(lowerQ) != std::string::npos ||
        built.pinyinInitials.find(lowerQ) != std::string::npos) {
        return true;
    }
    const std::string zhCombined = std::string(cat.zhTitle) + " " + std::string(entry.zhTitle);
    const std::string enCombined = stageToLowerAscii(std::string(cat.enTitle) + " " + std::string(entry.enTitle));
    return zhCombined.find(lowerQ) != std::string::npos || enCombined.find(lowerQ) != std::string::npos;
}

void populateSyntheticStageMenu(
    SyntheticProfileKind kind,
    const std::vector<int>& parentPath,
    const std::string& lowerQ,
    bool useZh,
    std::vector<StageMenuItemInfo>& outItems) {
    outItems.clear();
    const SyntheticMenuProfile profile = getSyntheticMenuProfile(kind);

    if (!lowerQ.empty() && parentPath.empty()) {
        for (size_t c = 0; c < profile.categoryCount; ++c) {
            const auto& cat = profile.categories[c];
            for (size_t i = 0; i < cat.entryCount; ++i) {
                const auto& entry = cat.entries[i];
                if (entry.isSeparator) {
                    continue;
                }
                StageMenuItemInfo item = buildSyntheticEntryItem(
                    cat,
                    entry,
                    static_cast<int>(c),
                    static_cast<int>(i),
                    useZh);
                if (syntheticEntryMatchesQuery(cat, entry, item, lowerQ)) {
                    outItems.push_back(std::move(item));
                }
            }
        }
        return;
    }

    if (parentPath.empty()) {
        for (size_t c = 0; c < profile.categoryCount; ++c) {
            const auto& cat = profile.categories[c];
            StageMenuItemInfo top{};
            top.title = useZh ? cat.zhTitle : cat.enTitle;
            top.menuPath = {static_cast<int>(c)};
            top.enabled = true;
            top.hasSubmenu = true;
            computeStagePinyin(cat.zhTitle, top.pinyinFull, top.pinyinInitials);
            outItems.push_back(std::move(top));
        }
        return;
    }

    if (parentPath.size() == 1) {
        const int catIdx = parentPath[0];
        if (catIdx < 0 || static_cast<size_t>(catIdx) >= profile.categoryCount) {
            return;
        }
        const auto& cat = profile.categories[static_cast<size_t>(catIdx)];
        for (size_t i = 0; i < cat.entryCount; ++i) {
            const auto& entry = cat.entries[i];
            StageMenuItemInfo item = buildSyntheticEntryItem(
                cat,
                entry,
                catIdx,
                static_cast<int>(i),
                useZh);
            if (item.isSeparator) {
                if (lowerQ.empty()) {
                    outItems.push_back(std::move(item));
                }
            } else if (syntheticEntryMatchesQuery(cat, entry, item, lowerQ)) {
                outItems.push_back(std::move(item));
            }
        }
    }
}

bool isExtendedVirtualKey(WORD vk) {
    switch (vk) {
        case VK_LEFT:
        case VK_UP:
        case VK_RIGHT:
        case VK_DOWN:
        case VK_PRIOR:
        case VK_NEXT:
        case VK_END:
        case VK_HOME:
        case VK_INSERT:
        case VK_DELETE:
            return true;
        default:
            return false;
    }
}

INPUT makeKeyEventInput(WORD vk, bool keyUp) {
    INPUT in{};
    in.type = INPUT_KEYBOARD;
    in.ki.wVk = vk;
    in.ki.wScan = static_cast<WORD>(MapVirtualKeyW(vk, MAPVK_VK_TO_VSC));
    DWORD flags = keyUp ? KEYEVENTF_KEYUP : 0;
    if (isExtendedVirtualKey(vk)) {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    in.ki.dwFlags = flags;
    return in;
}

bool isWindowQueueAliveFast(HWND hwnd, UINT timeoutMs) {
    if (!hwnd || !IsWindow(hwnd) || IsHungAppWindow(hwnd)) {
        return false;
    }
    DWORD_PTR dummy = 0;
    return SendMessageTimeoutW(hwnd, WM_NULL, 0, 0, SMTO_ABORTIFHUNG, timeoutMs, &dummy) != 0;
}

// Focuses `targetHwnd` (or its active owned modal popup) and strictly verifies foreground ownership
// so synthetic shortcut chords can NEVER fire into an unrelated physical-monitor window.
bool ensureWindowFocusedForShortcut(HWND targetHwnd, uint32_t resolvedPid) {
    if (!isWindowQueueAliveFast(targetHwnd, 80)) {
        return false;
    }
    HWND effectiveHwnd = targetHwnd;
    if (!IsWindowEnabled(targetHwnd)) {
        HWND popup = GetWindow(targetHwnd, GW_ENABLEDPOPUP);
        if (popup && popup != targetHwnd && isWindowQueueAliveFast(popup, 60)) {
            effectiveHwnd = popup;
        }
    }

    DWORD rawTargetPid = 0;
    GetWindowThreadProcessId(targetHwnd, &rawTargetPid);

    auto isFgOwned = [&](HWND fg) -> bool {
        if (!fg || !IsWindow(fg)) {
            return false;
        }
        if (fg == targetHwnd || fg == effectiveHwnd) {
            return true;
        }
        if (GetAncestor(fg, GA_ROOT) == targetHwnd || GetAncestor(fg, GA_ROOTOWNER) == targetHwnd) {
            return true;
        }
        DWORD fgPid = 0;
        GetWindowThreadProcessId(fg, &fgPid);
        const bool sameProcess =
            (fgPid != 0) && (fgPid == rawTargetPid || (resolvedPid != 0 && fgPid == resolvedPid));
        if (sameProcess && !isStandardStageCandidateWindow(fg, false)) {
            return true;
        }
        return false;
    };

    if (isFgOwned(GetForegroundWindow())) {
        return true;
    }

    MSG dummyMsg{};
    PeekMessageW(&dummyMsg, nullptr, 0, 0, PM_NOREMOVE);

    AllowSetForegroundWindow(ASFW_ANY);
    SetWindowPos(
        effectiveHwnd,
        HWND_TOP,
        0,
        0,
        0,
        0,
        SWP_NOMOVE | SWP_NOSIZE | SWP_ASYNCWINDOWPOS);
    SetForegroundWindow(effectiveHwnd);

    if (!isFgOwned(GetForegroundWindow())) {
        HWND fg = GetForegroundWindow();
        const DWORD curTid = GetCurrentThreadId();
        const DWORD fgTid = isWindowQueueAliveFast(fg, 50) ? GetWindowThreadProcessId(fg, nullptr) : 0;
        const DWORD targetTid = GetWindowThreadProcessId(effectiveHwnd, nullptr);
        const bool attachedFg =
            (fgTid != 0 && fgTid != curTid) && (AttachThreadInput(curTid, fgTid, TRUE) != FALSE);
        const bool attachedTarget =
            (targetTid != 0 && targetTid != curTid && targetTid != fgTid) &&
            (AttachThreadInput(curTid, targetTid, TRUE) != FALSE);
        BringWindowToTop(effectiveHwnd);
        SetForegroundWindow(effectiveHwnd);
        SetActiveWindow(effectiveHwnd);
        if (attachedTarget) {
            AttachThreadInput(curTid, targetTid, FALSE);
        }
        if (attachedFg) {
            AttachThreadInput(curTid, fgTid, FALSE);
        }
    }

    if (!isFgOwned(GetForegroundWindow())) {
        INPUT altPress[2]{};
        altPress[0] = makeKeyEventInput(VK_MENU, false);
        altPress[1] = makeKeyEventInput(0xFF, false);
        SendInput(2, altPress, sizeof(INPUT));

        SetForegroundWindow(effectiveHwnd);

        INPUT altRelease[2]{};
        altRelease[0] = makeKeyEventInput(0xFF, true);
        altRelease[1] = makeKeyEventInput(VK_MENU, true);
        SendInput(2, altRelease, sizeof(INPUT));
    }

    for (int i = 0; i < 3; ++i) {
        if (isFgOwned(GetForegroundWindow())) {
            return true;
        }
        Sleep(8);
    }
    return isFgOwned(GetForegroundWindow());
}

StageMenuInvokeOutput invokeSyntheticStageMenu(
    HWND hwnd,
    uint32_t pid,
    SyntheticProfileKind kind,
    const std::vector<int>& menuPath,
    bool useZh) {
    StageMenuInvokeOutput out{};
    if (menuPath.size() != 2) {
        out.error = "menu_item_not_invokable";
        return out;
    }
    const SyntheticMenuProfile profile = getSyntheticMenuProfile(kind);
    const int catIdx = menuPath[0];
    const int itemIdx = menuPath[1];
    if (catIdx < 0 || static_cast<size_t>(catIdx) >= profile.categoryCount) {
        out.error = "menu_item_not_found";
        return out;
    }
    const auto& cat = profile.categories[static_cast<size_t>(catIdx)];
    if (itemIdx < 0 || static_cast<size_t>(itemIdx) >= cat.entryCount) {
        out.error = "menu_item_not_found";
        return out;
    }
    const auto& entry = cat.entries[static_cast<size_t>(itemIdx)];
    if (entry.isSeparator || entry.vk == 0) {
        out.error = "menu_item_not_invokable";
        return out;
    }

    if (!ensureWindowFocusedForShortcut(hwnd, pid)) {
        out.error = "menu_target_focus_unavailable";
        return out;
    }
    if (HWND fg = GetForegroundWindow(); fg && IsWindow(fg)) {
        StageInputManagerWin::instance().ensureAsciiImeClosedFast(fg);
    }

    std::vector<WORD> activeMods;
    activeMods.reserve(3);
    if ((entry.mods & kModCtrl) != 0) {
        activeMods.push_back(VK_CONTROL);
    }
    if ((entry.mods & kModAlt) != 0) {
        activeMods.push_back(VK_MENU);
    }
    if ((entry.mods & kModShift) != 0) {
        activeMods.push_back(VK_SHIFT);
    }

    std::vector<INPUT> seq;
    seq.reserve(activeMods.size() * 2 + 2);
    for (WORD modVk : activeMods) {
        seq.push_back(makeKeyEventInput(modVk, false));
    }
    seq.push_back(makeKeyEventInput(entry.vk, false));
    seq.push_back(makeKeyEventInput(entry.vk, true));
    for (auto it = activeMods.rbegin(); it != activeMods.rend(); ++it) {
        seq.push_back(makeKeyEventInput(*it, true));
    }

    const UINT sent = SendInput(static_cast<UINT>(seq.size()), seq.data(), sizeof(INPUT));
    if (sent != static_cast<UINT>(seq.size())) {
        out.error = "menu_shortcut_inject_failed";
        return out;
    }

    out.ok = true;
    out.triggeredTitle = useZh ? entry.zhTitle : entry.enTitle;
    return out;
}

StageMenuListOutput queryStageMenuForHwnd(
    HWND hwnd,
    uint32_t pid,
    const std::string& appName,
    const std::string& exePath,
    const std::vector<int>& parentPath,
    bool hasParentPath,
    const std::string& query) {
    StageMenuListOutput out{};
    out.pid = pid;
    out.appName = appName;
    out.parentPath = parentPath;
    out.hasParentPath = hasParentPath;

    if (!hwnd || !IsWindow(hwnd)) {
        return out;
    }
    if (!IsWindowEnabled(hwnd)) {
        out.error = "window_disabled_by_modal_dialog";
        return out;
    }

    const std::string lowerQ = stageToLowerAscii(query);

    // Path 1: Zero-flicker Classic Win32 HMENU
    HMENU rootMenu = GetMenu(hwnd);
    if (hasReadableClassicMenuRoot(rootMenu)) {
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

    // Path 2: Modern Self-Drawn UIA MenuBar (WinUI 3 / WPF / Qt, including custom TitleBars)
    bool handledByUia = false;
    const HRESULT comHr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    IUIAutomation* uia = nullptr;
    if (SUCCEEDED(CoCreateInstance(
            __uuidof(CUIAutomation),
            nullptr,
            CLSCTX_INPROC_SERVER,
            __uuidof(IUIAutomation),
            reinterpret_cast<void**>(&uia))) &&
        uia) {
        if (IUIAutomationElement* bar = findDrawnUiaMenuBar(uia, hwnd)) {
            auto curEls = getUiaMenuChildren(uia, bar);
            if (hasReadableUiaTopItems(uia, curEls)) {
                handledByUia = true;
                if (!lowerQ.empty() && parentPath.empty()) {
                    for (size_t i = 0; i < curEls.size(); ++i) {
                        StageMenuItemInfo topInfo = buildUiaStageMenuItem(uia, curEls[i], {static_cast<int>(i)}, "");
                        if (topInfo.hasSubmenu) {
                            std::vector<IUIAutomationElement*> seen;
                            auto subEls = expandAndGetUiaSubmenuChildren(uia, hwnd, out.pid, bar, curEls[i], seen);
                            for (size_t j = 0; j < subEls.size(); ++j) {
                                StageMenuItemInfo subInfo = buildUiaStageMenuItem(
                                    uia,
                                    subEls[j],
                                    {static_cast<int>(i), static_cast<int>(j)},
                                    topInfo.breadcrumb);
                                if (!subInfo.isSeparator && !subInfo.title.empty()) {
                                    if (stageToLowerAscii(subInfo.title).find(lowerQ) != std::string::npos ||
                                        stageToLowerAscii(subInfo.breadcrumb).find(lowerQ) != std::string::npos ||
                                        (!subInfo.shortcut.empty() &&
                                         stageToLowerAscii(subInfo.shortcut).find(lowerQ) != std::string::npos) ||
                                        subInfo.pinyinFull.find(lowerQ) != std::string::npos ||
                                        subInfo.pinyinInitials.find(lowerQ) != std::string::npos) {
                                        out.items.push_back(std::move(subInfo));
                                    }
                                }
                            }
                            releaseUiaElements(subEls);
                            collapseUiaMenuItemSafe(curEls[i]);
                        } else if (!topInfo.isSeparator && !topInfo.title.empty()) {
                            if (stageToLowerAscii(topInfo.title).find(lowerQ) != std::string::npos ||
                                topInfo.pinyinFull.find(lowerQ) != std::string::npos ||
                                topInfo.pinyinInitials.find(lowerQ) != std::string::npos) {
                                out.items.push_back(std::move(topInfo));
                            }
                        }
                    }
                    releaseUiaElements(curEls);
                } else {
                    std::string crumb;
                    std::vector<IUIAutomationElement*> expandedChain;
                    std::vector<IUIAutomationElement*> seenFlyouts;
                    bool pathValid = true;

                    for (size_t d = 0; d < parentPath.size(); ++d) {
                        const int idx = parentPath[d];
                        if (idx < 0 || static_cast<size_t>(idx) >= curEls.size()) {
                            pathValid = false;
                            break;
                        }
                        IUIAutomationElement* stepEl = curEls[static_cast<size_t>(idx)];
                        std::vector<int> prefix(parentPath.begin(), parentPath.begin() + static_cast<ptrdiff_t>(d + 1));
                        StageMenuItemInfo stepInfo = buildUiaStageMenuItem(uia, stepEl, prefix, crumb);
                        crumb = stepInfo.breadcrumb;

                        IUIAutomationElement* flyoutParent = nullptr;
                        if (d > 0) {
                            IUIAutomationTreeWalker* w = nullptr;
                            if (SUCCEEDED(uia->get_ControlViewWalker(&w)) && w) {
                                w->GetParentElement(stepEl, &flyoutParent);
                                w->Release();
                            }
                            if (flyoutParent) {
                                seenFlyouts.push_back(flyoutParent);
                            }
                        }

                        stepEl->AddRef();
                        expandedChain.push_back(stepEl);
                        auto nextEls = expandAndGetUiaSubmenuChildren(uia, hwnd, out.pid, bar, stepEl, seenFlyouts);
                        releaseUiaElements(curEls);
                        curEls = std::move(nextEls);
                        if (curEls.empty()) {
                            pathValid = false;
                            break;
                        }
                    }

                    if (pathValid) {
                        for (size_t i = 0; i < curEls.size() && out.items.size() < 200; ++i) {
                            std::vector<int> itemPath = parentPath;
                            itemPath.push_back(static_cast<int>(i));
                            StageMenuItemInfo item = buildUiaStageMenuItem(uia, curEls[i], itemPath, crumb);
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

                    releaseUiaElements(curEls);
                    releaseUiaElements(seenFlyouts);
                    if (!expandedChain.empty()) {
                        for (auto it = expandedChain.rbegin(); it != expandedChain.rend(); ++it) {
                            collapseUiaMenuItemSafe(*it);
                            (*it)->Release();
                        }
                        Sleep(22);
                    }
                }
            } else {
                releaseUiaElements(curEls);
            }
            bar->Release();
        }
        uia->Release();
    }
    if (SUCCEEDED(comHr)) {
        CoUninitialize();
    }
    if (handledByUia) {
        return out;
    }

    // Path 3: Zero-Flicker Standard Shortcut Command Menu (`ADR-0143`)
    const SyntheticProfileKind profileKind = classifySyntheticMenuProfile(hwnd, appName, exePath);
    populateSyntheticStageMenu(profileKind, parentPath, lowerQ, preferChineseSyntheticLabels(), out.items);
    return out;
}

StageMenuInvokeOutput invokeStageMenuForHwnd(
    HWND hwnd,
    uint32_t pid,
    const std::string& appName,
    const std::string& exePath,
    const std::vector<int>& menuPath) {
    StageMenuInvokeOutput out{};
    if (menuPath.empty()) {
        out.error = "empty_menu_path";
        return out;
    }
    if (!hwnd || !IsWindow(hwnd)) {
        out.error = "menu_target_window_not_found";
        return out;
    }
    if (!IsWindowEnabled(hwnd)) {
        out.error = "window_disabled_by_modal_dialog";
        return out;
    }

    StageCoordinatorWin::instance().noteRemoteInteraction();

    // Path 1: Classic Win32 HMENU
    HMENU curMenu = GetMenu(hwnd);
    if (hasReadableClassicMenuRoot(curMenu)) {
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
        return out;
    }

    // Path 2: Native UIA MenuBar
    bool handledByUia = false;
    const HRESULT comHr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    IUIAutomation* uia = nullptr;
    if (SUCCEEDED(CoCreateInstance(
            __uuidof(CUIAutomation),
            nullptr,
            CLSCTX_INPROC_SERVER,
            __uuidof(IUIAutomation),
            reinterpret_cast<void**>(&uia))) &&
        uia) {
        if (IUIAutomationElement* bar = findDrawnUiaMenuBar(uia, hwnd)) {
            auto curEls = getUiaMenuChildren(uia, bar);
            if (hasReadableUiaTopItems(uia, curEls)) {
                handledByUia = true;
                std::string crumb;
                std::vector<IUIAutomationElement*> expandedChain;
                std::vector<IUIAutomationElement*> seenFlyouts;
                bool pathValid = true;

                for (size_t d = 0; d + 1 < menuPath.size(); ++d) {
                    const int idx = menuPath[d];
                    if (idx < 0 || static_cast<size_t>(idx) >= curEls.size()) {
                        pathValid = false;
                        out.error = "menu_item_not_found";
                        break;
                    }
                    IUIAutomationElement* stepEl = curEls[static_cast<size_t>(idx)];
                    std::vector<int> prefix(menuPath.begin(), menuPath.begin() + static_cast<ptrdiff_t>(d + 1));
                    StageMenuItemInfo stepInfo = buildUiaStageMenuItem(uia, stepEl, prefix, crumb);
                    crumb = stepInfo.breadcrumb;

                    if (d > 0) {
                        IUIAutomationTreeWalker* w = nullptr;
                        IUIAutomationElement* flyoutParent = nullptr;
                        if (SUCCEEDED(uia->get_ControlViewWalker(&w)) && w) {
                            w->GetParentElement(stepEl, &flyoutParent);
                            w->Release();
                        }
                        if (flyoutParent) {
                            seenFlyouts.push_back(flyoutParent);
                        }
                    }

                    stepEl->AddRef();
                    expandedChain.push_back(stepEl);
                    auto nextEls = expandAndGetUiaSubmenuChildren(uia, hwnd, pid, bar, stepEl, seenFlyouts);
                    releaseUiaElements(curEls);
                    curEls = std::move(nextEls);
                    if (curEls.empty()) {
                        pathValid = false;
                        out.error = "menu_submenu_missing";
                        break;
                    }
                }

                if (pathValid) {
                    const int leafIdx = menuPath.back();
                    if (leafIdx >= 0 && static_cast<size_t>(leafIdx) < curEls.size()) {
                        IUIAutomationElement* target = curEls[static_cast<size_t>(leafIdx)];
                        StageMenuItemInfo info = buildUiaStageMenuItem(uia, target, menuPath, crumb);
                        if (!info.enabled || info.isSeparator) {
                            out.error = "menu_item_not_invokable";
                        } else {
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
                            }
                            if (!out.ok) {
                                IUIAutomationTogglePattern* tog = nullptr;
                                if (SUCCEEDED(target->GetCurrentPatternAs(
                                        UIA_TogglePatternId,
                                        __uuidof(IUIAutomationTogglePattern),
                                        reinterpret_cast<void**>(&tog))) &&
                                    tog) {
                                    if (SUCCEEDED(tog->Toggle())) {
                                        out.ok = true;
                                        out.triggeredTitle = info.title;
                                    }
                                    tog->Release();
                                }
                            }
                            if (!out.ok) {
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
                    } else {
                        out.error = "menu_item_not_found";
                    }
                }

                releaseUiaElements(curEls);
                releaseUiaElements(seenFlyouts);
                for (auto it = expandedChain.rbegin(); it != expandedChain.rend(); ++it) {
                    if (!out.ok) {
                        collapseUiaMenuItemSafe(*it);
                    }
                    (*it)->Release();
                }
            } else {
                releaseUiaElements(curEls);
            }
            bar->Release();
        }
        uia->Release();
    }
    if (SUCCEEDED(comHr)) {
        CoUninitialize();
    }
    if (handledByUia) {
        if (!out.ok && out.error.empty()) {
            out.error = "menu_invoke_failed";
        }
        return out;
    }

    // Path 3: Zero-Flicker Standard Shortcut Command Menu
    const SyntheticProfileKind profileKind = classifySyntheticMenuProfile(hwnd, appName, exePath);
    return invokeSyntheticStageMenu(hwnd, pid, profileKind, menuPath, preferChineseSyntheticLabels());
}

} // namespace

StageMenuListOutput queryStageMenuWin(
    uint32_t requestedPid,
    const std::vector<int>& parentPath,
    bool hasParentPath,
    const std::string& query) {
    uint32_t resolvedPid = 0;
    std::string appName;
    std::string exePath;
    HWND hwnd = resolveMenuTargetHwnd(requestedPid, resolvedPid, appName, exePath);
    if (!hwnd) {
        StageMenuListOutput empty{};
        empty.parentPath = parentPath;
        empty.hasParentPath = hasParentPath;
        return empty;
    }
    return queryStageMenuForHwnd(hwnd, resolvedPid, appName, exePath, parentPath, hasParentPath, query);
}

StageMenuInvokeOutput invokeStageMenuWin(uint32_t requestedPid, const std::vector<int>& menuPath) {
    if (menuPath.empty()) {
        StageMenuInvokeOutput empty{};
        empty.error = "empty_menu_path";
        return empty;
    }
    uint32_t resolvedPid = 0;
    std::string appName;
    std::string exePath;
    HWND hwnd = resolveMenuTargetHwnd(requestedPid, resolvedPid, appName, exePath);
    if (!hwnd) {
        StageMenuInvokeOutput missing{};
        missing.error = "menu_target_window_not_found";
        return missing;
    }
    return invokeStageMenuForHwnd(hwnd, resolvedPid, appName, exePath, menuPath);
}

bool runSelfTestStageMenuWin(std::string& outError) {
    outError.clear();

    // 1. Verify profile classification & bilingual + Pinyin + shortcut search across all 5 mainstream families
    if (classifySyntheticMenuProfile(nullptr, "Google Chrome", "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe") !=
        SyntheticProfileKind::Browser) {
        outError = "browser_profile_classification_failed";
        return false;
    }
    if (classifySyntheticMenuProfile(nullptr, "Antigravity", "C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe") !=
            SyntheticProfileKind::CodeEditor ||
        classifySyntheticMenuProfile(nullptr, "Visual Studio Code", "C:\\Program Files\\Microsoft VS Code\\Code.exe") !=
            SyntheticProfileKind::CodeEditor) {
        outError = "editor_profile_classification_failed";
        return false;
    }
    if (classifySyntheticMenuProfile(nullptr, "File Explorer", "C:\\Windows\\explorer.exe") !=
        SyntheticProfileKind::FileExplorer) {
        outError = "explorer_profile_classification_failed";
        return false;
    }
    if (classifySyntheticMenuProfile(nullptr, "Windows Terminal", "C:\\Program Files\\WindowsApps\\wt\\WindowsTerminal.exe") !=
        SyntheticProfileKind::Terminal) {
        outError = "terminal_profile_classification_failed";
        return false;
    }

    std::vector<StageMenuItemInfo> items;
    populateSyntheticStageMenu(SyntheticProfileKind::Browser, {}, "hfgb", true, items);
    if (items.empty() || items[0].shortcut != "Ctrl+Shift+T") {
        outError = "browser_pinyin_search_hfgb_failed";
        return false;
    }
    populateSyntheticStageMenu(SyntheticProfileKind::CodeEditor, {}, "mlmb", true, items);
    if (items.empty() || items[0].shortcut != "Ctrl+Shift+P") {
        outError = "editor_pinyin_search_mlmb_failed";
        return false;
    }
    populateSyntheticStageMenu(SyntheticProfileKind::CodeEditor, {}, "command palette", false, items);
    if (items.empty() || items[0].shortcut != "Ctrl+Shift+P") {
        outError = "editor_english_search_failed";
        return false;
    }
    populateSyntheticStageMenu(SyntheticProfileKind::FileExplorer, {}, "xjwjj", true, items);
    if (items.empty() || items[0].shortcut != "Ctrl+Shift+N") {
        outError = "explorer_pinyin_search_xjwjj_failed";
        return false;
    }

    // 2. Live Win32 menu-less WS_OVERLAPPEDWINDOW test:
    // Verifies NonClient TitleBar `SystemMenuBar` is NOT mistaken for an app menu bar (`WSM-02`),
    // falls through cleanly to Path 3 (`WSM-03`), and delivers atomic `Ctrl+Shift+P` chord with 0 stuck modifiers (`WSM-05`).
    struct ChordCaptureState {
        std::atomic<WORD> lastKeyDownVk{0};
        std::atomic<bool> ctrlHeldAtKeyDown{false};
        std::atomic<bool> shiftHeldAtKeyDown{false};
    } capture{};

    const wchar_t* kTestCls = L"OrbisStageMenuFallbackTestWnd";
    WNDCLASSEXW wc{};
    wc.cbSize = sizeof(wc);
    wc.hInstance = GetModuleHandleW(nullptr);
    wc.lpszClassName = kTestCls;
    wc.lpfnWndProc = [](HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) -> LRESULT {
        if (msg == WM_NCCREATE) {
            auto* cs = reinterpret_cast<CREATESTRUCTW*>(lp);
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(cs->lpCreateParams));
        } else if (msg == WM_KEYDOWN) {
            auto* st = reinterpret_cast<ChordCaptureState*>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
            if (st && wp != VK_CONTROL && wp != VK_SHIFT && wp != VK_MENU) {
                st->lastKeyDownVk.store(static_cast<WORD>(wp), std::memory_order_release);
                st->ctrlHeldAtKeyDown.store((GetKeyState(VK_CONTROL) & 0x8000) != 0, std::memory_order_release);
                st->shiftHeldAtKeyDown.store((GetKeyState(VK_SHIFT) & 0x8000) != 0, std::memory_order_release);
                return 0;
            }
        }
        return DefWindowProcW(hwnd, msg, wp, lp);
    };
    RegisterClassExW(&wc);

    HWND prevFg = GetForegroundWindow();
    HWND testWnd = CreateWindowExW(
        0,
        kTestCls,
        L"Orbis Menu-Less Workbench Test",
        WS_OVERLAPPEDWINDOW | WS_VISIBLE,
        140,
        140,
        520,
        360,
        nullptr,
        nullptr, // No HMENU! Exposes only Win32 NonClient SystemMenuBar under TitleBar.
        wc.hInstance,
        &capture);
    if (!testWnd) {
        outError = "create_menuless_test_window_failed";
        return false;
    }

    MSG msg{};
    while (PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE)) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }

    const uint32_t selfPid = GetCurrentProcessId();
    const auto topOut = queryStageMenuForHwnd(
        testWnd,
        selfPid,
        "Code",
        "C:\\Program Files\\Microsoft VS Code\\Code.exe",
        {},
        false,
        "");
    if (topOut.items.size() != 4) {
        DestroyWindow(testWnd);
        outError = "menuless_window_did_not_fall_through_to_4_editor_categories_got_" +
            std::to_string(topOut.items.size());
        return false;
    }

    const auto subOut = queryStageMenuForHwnd(
        testWnd,
        selfPid,
        "Code",
        "C:\\Program Files\\Microsoft VS Code\\Code.exe",
        {0},
        true,
        "");
    if (subOut.items.empty() || subOut.items[0].shortcut != "Ctrl+Shift+P") {
        DestroyWindow(testWnd);
        outError = "menuless_window_first_submenu_item_mismatch";
        return false;
    }

    const auto invOut = invokeStageMenuForHwnd(
        testWnd,
        selfPid,
        "Code",
        "C:\\Program Files\\Microsoft VS Code\\Code.exe",
        subOut.items[0].menuPath);

    for (int tick = 0; tick < 12; ++tick) {
        while (PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE)) {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        if (capture.lastKeyDownVk.load(std::memory_order_acquire) == 'P') {
            break;
        }
        Sleep(8);
    }

    if (invOut.ok) {
        if (capture.lastKeyDownVk.load(std::memory_order_acquire) != 'P' ||
            !capture.ctrlHeldAtKeyDown.load(std::memory_order_acquire) ||
            !capture.shiftHeldAtKeyDown.load(std::memory_order_acquire)) {
            DestroyWindow(testWnd);
            outError = "synthetic_chord_ctrl_shift_p_not_received_cleanly";
            return false;
        }
        if ((GetAsyncKeyState(VK_CONTROL) & 0x8000) != 0 ||
            (GetAsyncKeyState(VK_SHIFT) & 0x8000) != 0 ||
            (GetAsyncKeyState(VK_MENU) & 0x8000) != 0) {
            DestroyWindow(testWnd);
            outError = "synthetic_chord_left_stuck_modifier";
            return false;
        }
    } else if (invOut.error != "menu_target_focus_unavailable") {
        DestroyWindow(testWnd);
        outError = "unexpected_synthetic_invoke_error_" + invOut.error;
        return false;
    }

    DestroyWindow(testWnd);
    if (prevFg && IsWindow(prevFg)) {
        SetForegroundWindow(prevFg);
    }
    return true;
}

} // namespace orbis_stage_win
