import { describe, expect, it } from "vitest";
import {
  clearWorkspacePathCache,
  isWindowsWorkspacePath,
  isWorkspaceSubpathOrSame,
  normalizeWindowsPathSyntax,
  normalizeWorkspaceCwd,
  pickPreferredWorkspaceCwd,
  sameWorkspaceCwd,
  workspacePathKey,
} from "./workspace-path.js";

describe("workspace-path Windows drive and case normalization", () => {
  it("uppercases Windows drive letters and normalizes trailing slashes while preserving drive roots", () => {
    clearWorkspacePathCache();
    expect(isWindowsWorkspacePath("d:\\Projects\\Orbis")).toBe(true);
    expect(isWindowsWorkspacePath("D:/Projects/Orbis")).toBe(true);
    expect(isWindowsWorkspacePath("\\\\NAS\\Share\\Repo")).toBe(true);
    expect(isWindowsWorkspacePath("/Volumes/WD1TB/Orbis")).toBe(false);

    expect(normalizeWorkspaceCwd("d:\\Projects\\Orbis\\", { resolveNativeCase: false })).toBe("D:\\Projects\\Orbis");
    expect(normalizeWorkspaceCwd("c:\\", { resolveNativeCase: false })).toBe("C:\\");
    expect(normalizeWorkspaceCwd("d:/Projects/Orbis/", { resolveNativeCase: false })).toBe("D:/Projects/Orbis");
    // Preserve synthetic forward-slash fixtures when no on-disk directory exists.
    expect(normalizeWorkspaceCwd("D:/work/demo", { resolveNativeCase: false })).toBe("D:/work/demo");
  });

  it("adopts on-disk NTFS segment casing without redirecting logical symlinks or junctions", () => {
    expect(
      normalizeWorkspaceCwd("d:/projects/myrepo/", {
        platform: "win32",
        resolveNativeCase: () => "D:\\Projects\\MyRepo",
      }),
    ).toBe("D:\\Projects\\MyRepo");

    // A junction pointing to another volume/folder must keep its logical path rather than jumping to E:\Storage.
    expect(
      normalizeWorkspaceCwd("d:\\worktrees\\feature-a", {
        platform: "win32",
        resolveNativeCase: () => "E:\\Storage\\worktrees\\feature-a",
      }),
    ).toBe("D:\\worktrees\\feature-a");
  });

  it("matches Windows paths case- and slash-insensitively while keeping POSIX paths case-sensitive", () => {
    expect(workspacePathKey("d:\\Users\\Demo\\MyRepo\\")).toBe("d:\\users\\demo\\myrepo");
    expect(workspacePathKey("D:/Users/Demo/MyRepo")).toBe("d:\\users\\demo\\myrepo");
    expect(sameWorkspaceCwd("d:\\Users\\Demo\\MyRepo", "D:\\Users\\Demo\\MyRepo")).toBe(true);
    expect(sameWorkspaceCwd("d:/users/demo/myrepo/", "D:\\Users\\Demo\\MyRepo")).toBe(true);

    expect(sameWorkspaceCwd("/Users/demo/MyRepo", "/Users/demo/myrepo")).toBe(false);
    expect(sameWorkspaceCwd("/Users/demo/MyRepo/", "/Users/demo/MyRepo")).toBe(true);

    expect(isWorkspaceSubpathOrSame("c:\\users\\demo\\.orbis\\bot\\home\\work", "C:\\Users\\Demo\\.orbis\\bot\\home")).toBe(true);
    expect(isWorkspaceSubpathOrSame("C:\\Users\\Demo\\.orbis\\bot\\homework", "C:\\Users\\Demo\\.orbis\\bot\\home")).toBe(false);
    expect(isWorkspaceSubpathOrSame("/Users/demo/.orbis/bot/home", "/Users/Demo/.orbis/bot/home")).toBe(false);
  });

  it("selects the canonical uppercase backslash Windows path across mixed backend representations", () => {
    expect(pickPreferredWorkspaceCwd(["d:\\myrepo", "d:/MyRepo", "D:\\MyRepo"])).toBe("D:\\MyRepo");
    expect(pickPreferredWorkspaceCwd(["d:/myrepo", "D:/MyRepo"])).toBe("D:/MyRepo");
    expect(normalizeWindowsPathSyntax("d:/Users/demo//MyRepo/")).toBe("D:\\Users\\demo\\MyRepo");
  });
});
