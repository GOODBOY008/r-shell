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
