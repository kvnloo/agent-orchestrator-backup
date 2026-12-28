import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { connectHost, disconnectHost } from "../../lib/host-clients";
import { useUiStore } from "../../stores/ui-store";
import { useHostUpdateStore } from "../../hooks/useHostUpdates";

const saved = vi.hoisted(() => ({ entries: [] as Array<{ hostId: string; label: string; url: string }> }));
const account = vi.hoisted(() => ({ status: "authenticated" as "authenticated" | "unauthenticated", cloud: "" }));
const remotes = vi.hoisted(() => ({
	list: vi.fn(async () => saved.entries),
	add: vi.fn(async ({ label, url }: { label: string; url: string }) => {
		saved.entries = [{ hostId: "box-a", label, url }];
		return "online" as "online" | "incompatible";
	}),
	connect: vi.fn(async (url: string) => ({ hostId: "box-a", label: "Box A", url, base: "http://127.0.0.1:4000" })),
	disconnect: vi.fn(async () => undefined),
	remove: vi.fn(async () => undefined),
	checkHostUpdate: vi.fn(async (_url: string) => "0.15.3"),
	startHostUpdate: vi.fn(async (_url: string, _version?: string) => ({ version: "0.14.10", supported: true, method: "app" as const, state: "updating" as const })),
	rename: vi.fn(async (url: string, label: string) => {
		saved.entries = saved.entries.map((host) => host.url === url ? { ...host, label } : host);
		return true;
	}),
	linkAccountHost: vi.fn(async () => undefined),
	update: vi.fn(async (_oldUrl: string, changes: { label?: string; url?: string }) => {
		saved.entries = saved.entries.map((host) => ({ ...host, label: changes.label ?? host.label, url: changes.url ?? host.url }));
		return "online" as const;
	}),
}));
vi.mock("../../lib/bridge", () => ({ aoBridge: { remotes } }));
vi.mock("../../lib/cloud-session", () => ({ useCloudSession: () => ({ status: account.status, signIn: vi.fn() }) }));
vi.mock("../../hooks/useCloudLocalAuth", () => ({ useCloudLocalAuth: () => ({ available: false }) }));
vi.mock("../../hooks/useSettings", () => ({ useSettings: () => ({ settings: { cloudControlPlaneUrl: account.cloud } }) }));
const localUpdate = vi.hoisted(() => ({ status: { state: "idle" } as { state: string; version?: string } }));
vi.mock("../../hooks/useUpdateStatus", () => ({ useUpdateStatus: () => localUpdate.status }));

import { RemoteHostsSettings } from "./RemoteHostsSettings";

const renderSettings = () => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><RemoteHostsSettings /></QueryClientProvider>);

afterEach(() => {
	account.status = "authenticated";
	account.cloud = "";
	saved.entries = [];
	useUiStore.setState({ remoteHosts: false });
	remotes.connect.mockClear();
	remotes.list.mockClear();
	remotes.add.mockClear();
	remotes.update.mockClear();
	remotes.remove.mockClear();
	remotes.checkHostUpdate.mockClear();
	remotes.startHostUpdate.mockClear();
});

it("does not expose saved hosts or pairing controls before account sign-in", () => {
	account.status = "unauthenticated";
	saved.entries = [{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }];
	renderSettings();
	// The row names the requirement; the action is a short ghost "Sign in".
	expect(screen.getByText("Orchestrator Cloud")).toBeVisible();
	expect(screen.getByText("Sign in to connect remote hosts.")).toBeVisible();
	expect(screen.getByRole("button", { name: "Sign in" })).toBeVisible();
	expect(screen.queryByRole("button", { name: "Edit Box A" })).toBeNull();
	expect(remotes.list).not.toHaveBeenCalled();
});

it("does not connect a newly paired host after Remote hosts is turned off", async () => {
	useUiStore.setState({ remoteHosts: true });
	let finishAdd: ((health: "online") => void) | undefined;
	remotes.add.mockImplementationOnce(() => new Promise((resolve) => { finishAdd = resolve; }));
	renderSettings();
	fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Box A" } });
	fireEvent.change(screen.getByRole("textbox", { name: "Address" }), { target: { value: "http://box-a:3001" } });
	fireEvent.change(screen.getByLabelText("Pairing code or password"), { target: { value: "secret123" } });
	const submit = screen.getByRole("button", { name: "Add host" });
	fireEvent.click(submit);
	expect(submit).toBeDisabled();
	act(() => useUiStore.setState({ remoteHosts: false }));
	await act(async () => finishAdd?.("online"));
	await waitFor(() => expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue(""));
	expect(remotes.connect).not.toHaveBeenCalled();
});

it("pairs a host and shows it in the saved-host list", async () => {
	renderSettings();
	expect(screen.getByRole("switch", { name: "Connect to remote hosts" })).toHaveAttribute("aria-checked", "false");
	fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Box A" } });
	fireEvent.change(screen.getByRole("textbox", { name: "Address" }), { target: { value: "http://box-a:3001" } });
	fireEvent.change(screen.getByLabelText("Pairing code or password"), { target: { value: "secret123" } });
	fireEvent.click(screen.getByRole("button", { name: "Add host" }));
	await waitFor(() => expect(screen.getByText("Box A")).toBeVisible());
	expect(screen.getByRole("switch", { name: "Connect to remote hosts" })).toHaveAttribute("aria-checked", "true");
	expect(remotes.add).toHaveBeenCalledWith({ label: "Box A", url: "http://box-a:3001", password: "secret123" });
	expect(screen.getByLabelText("Pairing code or password")).toHaveAttribute("type", "password");
});

it("explains an incompatible host without adding it", async () => {
	remotes.add.mockResolvedValueOnce("incompatible");
	renderSettings();
	fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Box A" } });
	fireEvent.change(screen.getByRole("textbox", { name: "Address" }), { target: { value: "http://box-a:3001" } });
	fireEvent.change(screen.getByLabelText("Pairing code or password"), { target: { value: "secret123" } });
	fireEvent.click(screen.getByRole("button", { name: "Add host" }));
	await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Update Orchestrator"));
	expect(saved.entries).toEqual([]);
});

it("explains how to re-pair a saved host without an identity", async () => {
	saved.entries = [{ hostId: "", label: "Old Box", url: "http://old-box:3001" }];
	renderSettings();
	await screen.findByText(/Old Box/);
	expect(screen.getByText(/edit this host and enter its connection password/i)).toBeVisible();
	fireEvent.click(screen.getByRole("button", { name: "Edit Old Box" }));
	expect(screen.getByLabelText("Pairing code or password")).toBeRequired();
	fireEvent.change(screen.getByLabelText("Pairing code or password"), { target: { value: "new-secret" } });
	fireEvent.click(screen.getByRole("button", { name: "Save host" }));
	await waitFor(() => expect(remotes.add).toHaveBeenCalledWith({
		label: "Old Box",
		url: "http://old-box:3001",
		password: "new-secret",
	}));
	expect(remotes.update).not.toHaveBeenCalled();
});

it("edits a saved host without reading or replacing its password", async () => {
	saved.entries = [{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }];
	renderSettings();
	await screen.findByRole("button", { name: "Edit Box A" });
	fireEvent.click(screen.getByRole("button", { name: "Edit Box A" }));
	expect(screen.getByLabelText("Pairing code or password")).toHaveValue("");
	expect(screen.getByLabelText("Pairing code or password")).not.toBeRequired();
	fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Office" } });
	fireEvent.change(screen.getByRole("textbox", { name: "Address" }), { target: { value: "http://office:3011" } });
	fireEvent.click(screen.getByRole("button", { name: "Save host" }));
	await waitFor(() => expect(remotes.update).toHaveBeenCalledWith("http://box-a:3001", {
		label: "Office",
		url: "http://office:3011",
	}));
	expect(await screen.findByText("Office")).toBeVisible();
});

it("renames an offline host through the account, and checks a host the account does not list", async () => {
	account.cloud = "https://cp.example.test";
	saved.entries = [{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }];
	renderSettings();
	const renameTo = async (from: string, to: string) => {
		fireEvent.click(await screen.findByRole("button", { name: `Edit ${from}` }));
		fireEvent.change(screen.getByLabelText("Pairing code or password").closest("form")!.querySelector("input[aria-label=Name]")!, { target: { value: to } });
		fireEvent.click(screen.getByRole("button", { name: "Save host" }));
	};
	await renameTo("Box A", "Office");
	expect(await screen.findByRole("button", { name: "Edit Office" })).toBeVisible();
	expect(remotes.update).not.toHaveBeenCalled();
	remotes.rename.mockResolvedValueOnce(false);
	await renameTo("Office", "Lab");
	await waitFor(() => expect(remotes.update).toHaveBeenCalledWith("http://box-a:3001", { label: "Lab", url: "http://box-a:3001" }));
});

it("requires confirmation before forgetting a host", async () => {
	saved.entries = [{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }];
	remotes.remove.mockImplementationOnce(async () => { saved.entries = []; });
	renderSettings();
	fireEvent.click(await screen.findByRole("button", { name: "Remove Box A" }));
	expect(remotes.remove).not.toHaveBeenCalled();
	expect(screen.getByText(/Sessions keep running on that host/i)).toBeVisible();
	fireEvent.click(screen.getByRole("button", { name: "Remove" }));
	await waitFor(() => expect(remotes.remove).toHaveBeenCalledWith("http://box-a:3001"));
	expect(await screen.findByText("No hosts yet. Add one below.")).toBeVisible();
});

it("shows each saved host's version with its update button and the auto-update switch", async () => {
	saved.entries = [{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }];
	useHostUpdateStore.setState({ localVersion: "0.15.0", byUrl: { "http://box-a:3001": { view: { version: "0.14.10", supported: true, state: "idle" } } } });
	useUiStore.setState({ autoUpdateRemoteHosts: false });
	renderSettings();
	await waitFor(() => expect(screen.getByText("Box A")).toBeVisible());
	expect(screen.getByText("· v0.14.10 →", { exact: false })).toBeVisible();
	expect(screen.getByText("v0.15.0")).toBeVisible();
	expect(screen.getByRole("button", { name: "Update Box A" })).toBeVisible();
	const autoUpdate = screen.getByRole("switch", { name: "Auto update remote hosts" });
	expect(autoUpdate).toHaveAttribute("aria-checked", "false");
	fireEvent.click(autoUpdate);
	expect(useUiStore.getState().autoUpdateRemoteHosts).toBe(true);
	expect(localStorage.getItem("ao.autoUpdateRemoteHosts")).toBe("true");
	useHostUpdateStore.setState({ byUrl: {} });
});

it("asks a computer running the desktop app which version it installs, then confirms that version", async () => {
	saved.entries = [{ hostId: "studio", label: "Studio Mac", url: "http://studio:3011" }];
	useHostUpdateStore.setState({ localVersion: "0.15.4", byUrl: { "http://studio:3011": { view: { version: "0.14.10", supported: true, method: "app", state: "idle" } } } });
	renderSettings();
	expect(await screen.findByText("· v0.14.10 · this computer v0.15.4", { exact: false })).toBeVisible();
	expect(screen.queryByText("v0.15.4")).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "Update Studio Mac" }));
	expect(remotes.checkHostUpdate).toHaveBeenCalledWith("http://studio:3011");
	expect(await screen.findByText("Update Orchestrator on Studio Mac to v0.15.3?")).toBeVisible();
	expect(remotes.startHostUpdate).not.toHaveBeenCalled();
	expect(screen.getByText("The app closes and relaunches on that computer. Its agents keep running.")).toBeVisible();
	fireEvent.click(screen.getByRole("button", { name: "Update" }));
	await waitFor(() => expect(remotes.startHostUpdate).toHaveBeenCalledWith("http://studio:3011", "0.15.3"));
	useHostUpdateStore.setState({ byUrl: {} });
});

it("shows why a computer running the desktop app named no version, and asks again on Retry", async () => {
	saved.entries = [{ hostId: "studio", label: "Studio Mac", url: "http://studio:3011" }];
	useHostUpdateStore.setState({ localVersion: "0.15.4", byUrl: { "http://studio:3011": { view: { version: "0.14.10", supported: true, method: "app", state: "idle" } } } });
	remotes.checkHostUpdate.mockRejectedValueOnce(new Error("Error invoking remote method 'remotes:checkHostUpdate': Error: No newer version is available for that computer."));
	renderSettings();
	fireEvent.click(await screen.findByRole("button", { name: "Update Studio Mac" }));
	expect((await screen.findByRole("alert")).textContent).toBe("No newer version is available for that computer.");
	expect(screen.queryByText(/Update Orchestrator on Studio Mac to/)).toBeNull();
	expect(remotes.startHostUpdate).not.toHaveBeenCalled();
	fireEvent.click(screen.getByRole("button", { name: "Update Studio Mac" }));
	expect(await screen.findByText("Update Orchestrator on Studio Mac to v0.15.3?")).toBeVisible();
	expect(remotes.checkHostUpdate).toHaveBeenCalledTimes(2);
	useHostUpdateStore.setState({ byUrl: {} });
});

it("asks one computer at a time, so an answer cannot change an open confirmation", async () => {
	saved.entries = [{ hostId: "studio", label: "Studio Mac", url: "http://studio:3011" }, { hostId: "office", label: "Office Mac", url: "http://office:3011" }];
	const app = { version: "0.14.10", supported: true, method: "app" as const, state: "idle" as const };
	useHostUpdateStore.setState({ localVersion: "0.15.4", byUrl: { "http://studio:3011": { view: app }, "http://office:3011": { view: app } } });
	let answerStudio: (version: string) => void = () => {};
	remotes.checkHostUpdate.mockImplementationOnce(() => new Promise<string>((resolve) => { answerStudio = resolve; }));
	renderSettings();
	fireEvent.click(await screen.findByRole("button", { name: "Update Studio Mac" }));
	const office = screen.getByRole("button", { name: "Update Office Mac" });
	expect(office).toBeDisabled();
	fireEvent.click(office);
	expect(remotes.checkHostUpdate).toHaveBeenCalledTimes(1);
	await act(async () => answerStudio("0.15.3"));
	expect(await screen.findByText("Update Orchestrator on Studio Mac to v0.15.3?")).toBeVisible();
	useHostUpdateStore.setState({ byUrl: {} });
});

it("labels the comparison with the version this computer runs, not one it has only downloaded", async () => {
	saved.entries = [{ hostId: "studio", label: "Studio Mac", url: "http://studio:3011" }];
	useHostUpdateStore.setState({ localVersion: "0.15.0", byUrl: { "http://studio:3011": { view: { version: "0.14.10", supported: true, method: "app", state: "idle" } } } });
	localUpdate.status = { state: "downloaded", version: "0.15.1" };
	renderSettings();
	expect(await screen.findByText("· v0.14.10 · this computer v0.15.0", { exact: false })).toBeVisible();
	expect(screen.queryByText(/0\.15\.1/)).toBeNull();
	localUpdate.status = { state: "idle" };
	useHostUpdateStore.setState({ byUrl: {} });
});

it("names the newer release this computer has downloaded as a self-hosted host's target", async () => {
	saved.entries = [{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }];
	useHostUpdateStore.setState({ localVersion: "0.15.0", byUrl: { "http://box-a:3001": { view: { version: "0.14.10", supported: true, method: "service", state: "idle" } } } });
	localUpdate.status = { state: "downloaded", version: "0.15.1" };
	renderSettings();
	expect(await screen.findByText("v0.15.1")).toBeVisible();
	fireEvent.click(screen.getByRole("button", { name: "Update Box A" }));
	await waitFor(() => expect(remotes.startHostUpdate).toHaveBeenCalledWith("http://box-a:3001"));
	expect(remotes.checkHostUpdate).not.toHaveBeenCalled();
	localUpdate.status = { state: "idle" };
	useHostUpdateStore.setState({ byUrl: {} });
});

const LINUX = { hostId: "box-a", label: "Box A", url: "http://box-a:3001", base: "http://127.0.0.1:4000" };
const MAC = { hostId: "studio", label: "Studio Mac", url: "http://studio:3011", base: "http://127.0.0.1:4001" };

/** Two connected machines on the account, with AO Cloud and their health checks faked at the network edge. */
async function withCloudHosts(levels: Record<string, string>, run: (cloud: { puts: string[]; refuse: boolean; listDown: boolean }) => Promise<void>) {
	const cloud = { puts: [] as string[], refuse: false, listDown: false };
	const bridge = (window as unknown as { ao: { cloudCp: { request: unknown } } }).ao.cloudCp;
	const originalRequest = bridge.request;
	bridge.request = async ({ path, method, body }: { path: string; method: string; body?: string }) => {
		if (method === "GET") return cloud.listDown ? { status: 503, headers: {}, body: "" } : { status: 200, headers: {}, body: JSON.stringify({ hosts: Object.entries(levels).map(([hostId, cloudAccess]) => ({ hostId, label: hostId, url: "", cloudAccess })) }) };
		cloud.puts.push(`${path} ${body}`);
		if (cloud.refuse) return { status: 503, headers: {}, body: "" };
		levels[/hosts\/([^/]+)\/cloud-sessions$/.exec(path)![1]!] = (JSON.parse(body!) as { level: string }).level;
		return { status: 204, headers: {}, body: "" };
	};
	const health = vi.spyOn(window, "fetch").mockImplementation(async (input) => Response.json({ platform: String(input) === `${LINUX.base}/healthz` ? "linux" : "darwin" }));
	account.cloud = "https://cp.example.test";
	saved.entries = [LINUX, MAC, { hostId: "loose", label: "Loose", url: "http://loose:3001" }];
	for (const host of [LINUX, MAC]) {
		remotes.connect.mockResolvedValueOnce(host);
		await connectHost(host.url);
	}
	try {
		renderSettings();
		await run(cloud);
	} finally {
		await disconnectHost(LINUX.hostId);
		await disconnectHost(MAC.hostId);
		health.mockRestore();
		bridge.request = originalRequest;
	}
}

it("sets what Cloud agents may do on the picked host only, and offers Start sessions only on a Mac", async () => {
	await withCloudHosts({ "box-a": "off", studio: "start" }, async (cloud) => {
		await userEvent.click(await screen.findByRole("button", { name: "Cloud agents: Off, Box A" }));
		const start = await screen.findByRole("menuitemradio", { name: /^Start sessions/ });
		await waitFor(() => expect(start).toHaveAttribute("aria-disabled", "true"));
		expect(screen.getByText("Works only on a Mac.")).toBeVisible();

		cloud.listDown = true;
		await userEvent.click(screen.getByRole("menuitemradio", { name: /^Full access/ }));

		await waitFor(() => expect(screen.getByRole("button", { name: "Cloud agents: Full access, Box A" })).toBeEnabled());
		expect(cloud.puts).toEqual(['/api/cloud/v1/me/hosts/box-a/cloud-sessions {"level":"full"}']);
		await userEvent.click(await screen.findByRole("button", { name: "Cloud agents: Start sessions, Studio Mac" }));
		expect(await screen.findByRole("menuitemradio", { name: /^Start sessions/ })).not.toHaveAttribute("aria-disabled");
		expect(screen.queryByRole("button", { name: /^Cloud agents: .*, Loose$/, hidden: true })).toBeNull();
	});
});

it("says so and keeps the host's level when Cloud refuses the change", async () => {
	await withCloudHosts({ "box-a": "full" }, async (cloud) => {
		cloud.refuse = true;
		await userEvent.click(await screen.findByRole("button", { name: "Cloud agents: Full access, Box A" }));
		await userEvent.click(await screen.findByRole("menuitemradio", { name: /^Off/ }));

		expect(await screen.findByRole("alert")).toHaveTextContent("Could not change what Cloud agents can do on Box A.");
		expect(screen.getByRole("button", { name: "Cloud agents: Full access, Box A" })).toBeEnabled();
		expect(cloud.puts).toEqual(['/api/cloud/v1/me/hosts/box-a/cloud-sessions {"level":"off"}']);
	});
});
