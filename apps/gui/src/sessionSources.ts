import { createContext, useContext } from "react";
import type { useRunTree } from "./App";
import type { useAgents } from "./components";
import type { useQuestions } from "./questions";

// The window already subscribes to these sources for its sidebar. Keep them above
// the keyed session views so neither a split nor a chat switch refetches them.
type Sources = {
  tree: ReturnType<typeof useRunTree>;
  agents: ReturnType<typeof useAgents>;
  questions: ReturnType<typeof useQuestions>;
};

export const SessionSources = createContext<Sources | null>(null);
export function useSessionSources() {
  const sources = useContext(SessionSources);
  if (!sources) throw new Error("SessionSources provider missing");
  return sources;
}
