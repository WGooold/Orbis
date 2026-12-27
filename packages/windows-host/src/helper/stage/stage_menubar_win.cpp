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
        DWORD rawPid = 0;
        GetWindowThreadProcessId(primary, &rawPid);
        uint32_t effPid = 0;
        std::string appName, exe;
        resolveEffectiveWindowProcess(primary, effPid, appName, exe);
        if (requestedPid == 0 || requestedPid == effPid || requestedPid == rawPid) {
            outPid = effPid ? effPid : rawPid;
            outAppName = std::move(appName);
            return primary;
        }
    }

    HWND secondary = StageCoordinatorWin::instance().activeSecondaryHwnd();
    if (secondary && IsWindow(secondary)) {
        DWORD rawPid = 0;
        GetWindowThreadProcessId(secondary, &rawPid);
        uint32_t effPid = 0;
        std::string appName, exe;
        resolveEffectiveWindowProcess(secondary, effPid, appName, exe);
        if (requestedPid == effPid || requestedPid == rawPid) {
            outPid = effPid ? effPid : rawPid;
            outAppName = std::move(appName);
            return secondary;
        }
    }

    if (requestedPid > 0) {
        struct FindCtx {
            DWORD pid;
            HWND found = nullptr;
            uint32_t effPid = 0;
            std::string appName;
        } ctx{requestedPid, nullptr, 0, {}};
        EnumWindows(
            [](HWND hwnd, LPARAM lp) -> BOOL {
                auto* c = reinterpret_cast<FindCtx*>(lp);
                if (!isStandardStageCandidateWindow(hwnd, true)) return TRUE;
                DWORD rawPid = 0;
                GetWindowThreadProcessId(hwnd, &rawPid);
                uint32_t effPid = 0;
                std::string appName, exe;
                resolveEffectiveWindowProcess(hwnd, effPid, appName, exe);
                if (rawPid == c->pid || effPid == c->pid) {
                    c->found = hwnd;
                    c->effPid = effPid ? effPid : rawPid;
                    c->appName = std::move(appName);
                    return FALSE;
                }
                return TRUE;
            },
            reinterpret_cast<LPARAM>(&ctx));
        if (ctx.found) {
            outPid = ctx.effPid;
            outAppName = std::move(ctx.appName);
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
                // WinUI 3 / Qt expose UIA_MenuBarControlTypeId; .NET WPF `<Menu IsMainMenu="True">` exposes UIA_MenuControlTypeId!
                if ((ct == UIA_MenuBarControlTypeId || ct == UIA_MenuControlTypeId) &&
                    cur.parentType != UIA_TitleBarControlTypeId) {
                    BSTR autoId = nullptr;
                    child->get_CurrentAutomationId(&autoId);
                    const bool isSysMenu = autoId && _wcsicmp(autoId, L"SystemMenuBar") == 0;
                    if (autoId) SysFreeString(autoId);
                    if (!isSysMenu) {
                        bool hasMenuItemChild = (ct == UIA_MenuBarControlTypeId);
                        if (!hasMenuItemChild) {
                            IUIAutomationElement* sub = nullptr;
                            if (SUCCEEDED(walker->GetFirstChildElement(child, &sub))) {
                                while (sub) {
                                    CONTROLTYPEID sct = 0;
                                    sub->get_CurrentControlType(&sct);
                                    if (sct == UIA_MenuItemControlTypeId) {
                                        hasMenuItemChild = true;
                                        sub->Release();
                                        break;
                                    }
                                    IUIAutomationElement* nextSub = nullptr;
                                    walker->GetNextSiblingElement(sub, &nextSub);
                                    sub->Release();
                                    sub = nextSub;
                                }
                            }
                        }
                        if (hasMenuItemChild) {
                            child->AddRef();
                            foundBar = child;
                            break;
                        }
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

StageMenuItemInfo buildUiaStageMenuItem(IUIAutomation* uia, IUIAutomationElement* el, const std::vector<int>& path, const std::string& parentCrumb) {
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
                        if (tb) SysFreeString(tb);
                    }
                    IUIAutomationElement* next = nullptr;
                    walker->GetNextSiblingElement(ch, &next);
                    ch->Release();
                    ch = next;
                }
                if (ch) ch->Release();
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

void releaseUiaElements(std::vector<IUIAutomationElement*>& els) {
    for (auto* el : els) {
        if (el) el->Release();
    }
    els.clear();
}

void collapseUiaMenuItemSafe(IUIAutomationElement* el) {
    if (!el) return;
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
    if (!uia || !searchRoot) return bestChildren;

    IUIAutomationTreeWalker* walker = nullptr;
    if (FAILED(uia->get_ControlViewWalker(&walker)) || !walker) return bestChildren;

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
            if (child) child->Release();
        }
        cur.el->Release();
    }

    for (auto& rem : q) {
        if (rem.el) rem.el->Release();
    }
    walker->Release();
    return bestChildren;
}

// Expands `parentItem` and locates its materialized submenu items across:
// 1. Direct children / nested Menu under `parentItem` (WPF / Qt)
// 2. XAML PopupRoot inside `hwnd` (WinUI 3 XAML Islands / Win11 Notepad)
// 3. Top-level windowed popups belonging to `pid` (WinUI 3 WindowedPopup / Electron)
std::vector<IUIAutomationElement*> expandAndGetUiaSubmenuChildren(
    IUIAutomation* uia,
    HWND rootHwnd,
    uint32_t pid,
    IUIAutomationElement* menuBar,
    IUIAutomationElement* parentItem,
    std::vector<IUIAutomationElement*>& ioSeenFlyoutContainers) {
    if (!uia || !parentItem) return {};

    // Ensure the window is active so WinUI 3 XAML allows MenuBarItem flyout expansion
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
            // Re-assert Expand() in case a previous sibling MenuFlyout was finishing its close animation on attempt 0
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

        // 1. Direct children or nested Menu under `parentItem`
        auto direct = getUiaMenuChildren(uia, parentItem);
        if (!direct.empty()) return direct;

        auto inItem = findOpenMenuFlyoutChildrenInRoot(uia, parentItem, menuBar, ioSeenFlyoutContainers);
        if (!inItem.empty()) return inItem;

        // 2. XAML PopupRoot inside `rootHwnd`
        if (rootHwnd) {
            IUIAutomationElement* winRoot = nullptr;
            if (SUCCEEDED(uia->ElementFromHandle(rootHwnd, &winRoot)) && winRoot) {
                auto inWin = findOpenMenuFlyoutChildrenInRoot(uia, winRoot, menuBar, ioSeenFlyoutContainers);
                winRoot->Release();
                if (!inWin.empty()) return inWin;
            }
        }

        // 3. Top-level windowed popup belonging to `pid` (skipping standard sibling document windows!)
        if (pid > 0) {
            struct PopCtx {
                DWORD pid;
                HWND mainHwnd;
                std::vector<HWND> popups;
            } pctx{pid, rootHwnd, {}};
            EnumWindows(
                [](HWND w, LPARAM lp) -> BOOL {
                    auto* c = reinterpret_cast<PopCtx*>(lp);
                    if (w == c->mainHwnd || !IsWindowVisible(w)) return TRUE;
                    DWORD p = 0;
                    GetWindowThreadProcessId(w, &p);
                    if (p != c->pid) return TRUE;
                    // Never scan full sibling document windows (e.g. 15 other open Notepad/Edge windows);
                    // menu flyouts are WS_POPUP or owned by mainHwnd!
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
                    if (!inPop.empty()) return inPop;
                }
            }
        }
    }
    return {};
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
    if (!IsWindowEnabled(hwnd)) {
        out.error = "window_disabled_by_modal_dialog";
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
            auto curEls = getUiaMenuChildren(uia, bar);
            if (!lowerQ.empty() && parentPath.empty()) {
                // Global search across top-level UIA menu bar + 1st-level submenus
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
                        if (flyoutParent) seenFlyouts.push_back(flyoutParent);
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
                    // Let WinUI 3 XAML finish unmounting the flyout Popup before returning
                    Sleep(22);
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
    if (!IsWindowEnabled(hwnd)) {
        out.error = "window_disabled_by_modal_dialog";
        return out;
    }

    StageCoordinatorWin::instance().noteRemoteInteraction();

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
            auto curEls = getUiaMenuChildren(uia, bar);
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
                    if (flyoutParent) seenFlyouts.push_back(flyoutParent);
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
