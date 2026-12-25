import type { ProjectInfo } from "@quire/ui/api/types";
import type { Notification } from "@quire/ui/notify";
import type { WorkspaceOptions } from "@quire/ui/workspace";
import type { WebProject } from "../backend";

export function projectWorkspaceOptions(wp: WebProject, id: string, onOpen: (n: Notification) => void): WorkspaceOptions {
  return {
    backend: wp.backend,
    docs: () => wp.collab.docs,
    collab: () => wp.collab,
    me: () => wp.me,
    role: () => wp.role(),
    history: () => wp.collab.history,
    chat: wp.chat,
    notify: { api: wp.notify, projectId: () => id, onOpen },
    mentionCandidates: () => wp.members(),
    overview: (openThread) => wp.overview(openThread),
    trackChanges: { ...wp.trackChanges, members: () => wp.members() },
    storageKey: "quire.web.shell",
  };
}

export async function serverProjectInfo(wp: WebProject): Promise<ProjectInfo> {
  const project = wp.project();
  return {
    root: project.name,
    main: project.mainFile ?? "main.typ",
    files: await wp.backend.listFiles(),
  };
}
