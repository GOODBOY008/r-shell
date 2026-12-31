import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DirectoryTree } from "../components/directory-tree";

vi.mock("sonner", () => ({
  toast: { error: vi.fn() },
}));

function makeLoader(
  map: Record<string, string[]>,
): (path: string) => Promise<string[]> {
  return (path: string) => Promise.resolve(map[path] ?? []);
}

describe("DirectoryTree", () => {
  const defaultLoader = makeLoader({
    "/": ["home", "tmp"],
    "/home": ["user"],
    "/tmp": [],
  });

  it("preserves a deep folder's name, full path and hierarchy in a narrow tree", async () => {
    const parts = ["data", "jobs", "worker", "archive", "2026", "12", "31", "logs", "active"];
    const directories: Record<string, string[]> = {};
    let path = "/";
    for (const part of parts) {
      directories[path] = [part];
      path = path === "/" ? path + part : path + "/" + part;
    }
    render(<DirectoryTree loadDirectory={makeLoader(directories)} currentPath={path} onNavigate={vi.fn()} />);
    const button = await screen.findByLabelText("Navigate to " + path);
    expect(button.title).toBe(path);
    const row = button.closest('[role="treeitem"]');
    expect(row?.getAttribute("aria-level")).toBe(String(parts.length + 1));
    expect(row?.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("tree-row-" + path).style.paddingInlineStart).toContain("%");
  });

  it("bounds cold ancestor reads and drops queued work after a host switch", async () => {
    const names = Array.from({ length: 14 }, (_, index) => 'dir-' + index);
    const path = '/' + names.join('/');
    const release: Array<() => void> = [];
    const suspended = vi.fn(() => new Promise<string[]>(resolve => release.push(() => resolve([]))));
    const props = { currentPath: path, onNavigate: vi.fn() };
    const view = render(<DirectoryTree {...props} loadDirectory={suspended} />);
    const started = suspended.mock.calls.length;
    expect(started).toBeGreaterThan(0);
    expect(started).toBeLessThanOrEqual(2);

    let active = 0;
    let peak = 0;
    const loader = vi.fn(async (parent: string) => {
      const level = parent.split('/').filter(Boolean).length;
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      return [names[level]];
    });
    view.rerender(<DirectoryTree {...props} loadDirectory={loader} />);
    await act(async () => { release.forEach(finish => finish()); });
    const leaf = await screen.findByLabelText('Navigate to ' + path);
    expect(leaf.closest('[role=treeitem]')?.getAttribute('aria-selected')).toBe('true');
    expect(loader).toHaveBeenCalledTimes(names.length);
    expect(peak).toBeLessThanOrEqual(2);
    expect(suspended).toHaveBeenCalledTimes(started);
  });

  it("can retry opening a branch after the listing failed", async () => {
    const loader = vi.fn().mockResolvedValueOnce(['home']).mockRejectedValueOnce(new Error('busy')).mockResolvedValueOnce(['logs']);
    render(<DirectoryTree currentPath="/" loadDirectory={loader} onNavigate={vi.fn()} />);
    fireEvent.click(await screen.findByLabelText('Expand home'));
    await waitFor(() => expect(loader).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByLabelText('Collapse home'));
    fireEvent.click(screen.getByLabelText('Expand home'));
    expect(await screen.findByLabelText('Navigate to /home/logs')).toBeTruthy();
  });

  it("does not re-center the tree when a directory is expanded", async () => {
    const scrollSpy = vi.fn();
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollSpy;
    try {
      render(
        <DirectoryTree
          loadDirectory={defaultLoader}
          currentPath="/"
          onNavigate={() => {}}
        />,
      );

      const expand = await screen.findByLabelText("Expand home");
      // The active row is centered once when it first appears.
      await waitFor(() => expect(scrollSpy).toHaveBeenCalledTimes(1));

      fireEvent.click(expand);
      await screen.findByLabelText("Collapse home");

      // Expanding rebuilds the visible rows; re-centering on the active row
      // here used to yank the tree away from the folder just expanded.
      expect(scrollSpy).toHaveBeenCalledTimes(1);
    } finally {
      HTMLElement.prototype.scrollIntoView = original;
    }
  });

  it("re-centers the active row after a connection switch", async () => {
    const scrollSpy = vi.fn();
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollSpy;
    try {
      const loaderA = makeLoader({ "/": ["home"], "/home": [] });
      const loaderB = makeLoader({ "/": ["home", "tmp"], "/home": [], "/tmp": [] });
      const { rerender } = render(
        <DirectoryTree loadDirectory={loaderA} currentPath="/" onNavigate={() => {}} />,
      );
      await screen.findByLabelText("Expand home");
      await waitFor(() => expect(scrollSpy).toHaveBeenCalledTimes(1));

      // A new connection resets the tree; the active row must be brought
      // into view again even though currentPath did not change.
      rerender(
        <DirectoryTree loadDirectory={loaderB} currentPath="/" onNavigate={() => {}} />,
      );
      await waitFor(() => expect(scrollSpy).toHaveBeenCalledTimes(2));
    } finally {
      HTMLElement.prototype.scrollIntoView = original;
    }
  });

  it("keeps the latest refresh when earlier listings finish after a switch", async () => {
    let finishOld!: (names: string[]) => void;
    let finishFirst!: (names: string[]) => void;
    const old = new Promise<string[]>(resolve => { finishOld = resolve; });
    const first = new Promise<string[]>(resolve => { finishFirst = resolve; });
    const loader = vi.fn<() => Promise<string[]>>()
      .mockReturnValueOnce(first)
      .mockResolvedValue(["current"]);
    const props = { currentPath: "/", onNavigate: vi.fn() };
    const view = render(<DirectoryTree {...props} loadDirectory={() => old} />, { reactStrictMode: true });
    view.rerender(<DirectoryTree {...props} loadDirectory={loader} />);
    view.rerender(<DirectoryTree {...props} loadDirectory={loader} refreshPaths={["/"]} />);
    await screen.findByLabelText("Navigate to /current");
    await act(async () => {
      finishFirst(["superseded"]);
      finishOld(["other-host"]);
    });
    expect(loader).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText("Navigate to /current")).toBeTruthy();
    expect(screen.queryByLabelText("Navigate to /superseded")).toBeNull();
    expect(screen.queryByLabelText("Navigate to /other-host")).toBeNull();
  });

  it("restores cached expansion in Strict Mode and keeps it through ordinary rerenders", async () => {
    const initialNodes = new Map([
      ["/", [{ path: "/home", name: "home" }]],
      ["/home", [{ path: "/home/user", name: "user" }]],
    ]);
    const loader = vi.fn(defaultLoader);
    const props = { currentPath: "/", onNavigate: vi.fn() };
    const cached = { initialNodes, initialExpanded: new Set(["/", "/home"]), loadDirectory: loader };
    const view = render(<DirectoryTree {...props} loadDirectory={defaultLoader} />, { reactStrictMode: true });
    await screen.findByLabelText("Navigate to /tmp");
    view.rerender(<DirectoryTree {...props} {...cached} />);
    expect(screen.getByLabelText("Navigate to /home/user")).toBeTruthy();
    expect(screen.queryByLabelText("Navigate to /tmp")).toBeNull();
    fireEvent.click(screen.getByLabelText("Collapse home"));
    view.rerender(<DirectoryTree {...props} {...cached} onNavigate={vi.fn()} />);
    expect(screen.queryByLabelText("Navigate to /home/user")).toBeNull();
    expect(loader).not.toHaveBeenCalled();
  });

  it("lazy-loads and caches directory children on expand", async () => {
    const loader = vi.fn().mockImplementation(defaultLoader);

    render(
      <DirectoryTree
        loadDirectory={loader}
        currentPath="/"
        onNavigate={() => {}}
      />,
    );

    await waitFor(() => expect(loader).toHaveBeenCalledWith("/"));

    await screen.findByLabelText("Expand home");
    fireEvent.click(screen.getByLabelText("Expand home"));

    await waitFor(() => {
      const homeCalls = loader.mock.calls.filter((c) => c[0] === "/home");
      expect(homeCalls).toHaveLength(1);
    });

    // Second expand should NOT re-fetch (cache hit)
    fireEvent.click(screen.getByLabelText("Collapse home"));
    fireEvent.click(screen.getByLabelText("Expand home"));

    const homeCalls = loader.mock.calls.filter((c) => c[0] === "/home");
    expect(homeCalls).toHaveLength(1);
  });

  it("keeps the pane listing when an older request finishes and saves the latest scroll immediately", async () => {
    let finish!: (names: string[]) => void;
    const loader = vi.fn(() => new Promise<string[]>(resolve => { finish = resolve; }));
    const onSaveScroll = vi.fn();
    const props = { currentPath: "/", loadDirectory: loader, onNavigate: vi.fn(), onSaveScroll };
    const view = render(<DirectoryTree {...props} />);
    view.rerender(<DirectoryTree {...props} currentDirectories={["created"]} />);
    await screen.findByLabelText("Navigate to /created");
    await act(async () => finish(["stale"]));
    expect(screen.queryByLabelText("Navigate to /stale")).toBeNull();
    const tree = screen.getByRole("tree");
    tree.scrollTop = 41;
    fireEvent.scroll(tree);
    expect(onSaveScroll).toHaveBeenCalledWith(41);
    view.rerender(<DirectoryTree {...props} currentDirectories={["renamed"]} />);
    await screen.findByLabelText("Navigate to /renamed");
    expect(screen.queryByLabelText("Navigate to /created")).toBeNull();
    expect(loader).toHaveBeenCalledOnce();
  });

  it("clicking a row triggers navigation", async () => {
    const onNavigate = vi.fn();

    render(
      <DirectoryTree
        loadDirectory={defaultLoader}
        currentPath="/"
        onNavigate={onNavigate}
      />,
    );

    await screen.findByLabelText("Navigate to /home");

    fireEvent.click(screen.getByLabelText("Navigate to /home"));
    expect(onNavigate).toHaveBeenCalledWith("/home");
  });

  it("supports keyboard navigation and enter-to-navigate", async () => {
    const onNavigate = vi.fn();

    render(
      <DirectoryTree
        loadDirectory={defaultLoader}
        currentPath="/"
        onNavigate={onNavigate}
      />,
    );

    await screen.findByLabelText("Navigate to /home");

    const tree = screen.getByTestId("directory-tree");
    tree.focus();

    fireEvent.keyDown(tree, { key: "ArrowDown" });
    fireEvent.keyDown(tree, { key: "Enter" });

    expect(onNavigate).toHaveBeenCalledWith("/home");
  });

  beforeEach(() => vi.clearAllMocks());
});
