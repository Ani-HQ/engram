import { describe, expect, test } from "bun:test";

const { handoffPickUp, SERVER_INSTRUCTIONS } = require("../shim/instructions.js");
const taskId = `task_${"a".repeat(32)}`;

describe("handoff pick-up prompt", () => {
  test("names the task and how to load it", () => {
    const pickUp = handoffPickUp(taskId, "Fix invite errors");
    expect(pickUp.prompt).toBe(`Pick up my engram task "Fix invite errors" (${taskId}). Load it with resume_task, recheck the repo and tests, then keep going from its next step.`);
    expect(pickUp.say).toContain("Keep building");
  });

  test("cleans titles so the prompt stays one pasteable line", () => {
    const { prompt } = handoffPickUp(taskId, 'Ship "v2"\n```rm -rf```\t now');
    expect(prompt).not.toMatch(/[\n\t`]/);
    expect(prompt).toContain('"Ship v2 rm -rf now"');
    expect(handoffPickUp(taskId, "x".repeat(400)).prompt.length).toBeLessThan(300);
  });

  test("falls back to the task ID and refuses anything that is not one", () => {
    expect(handoffPickUp(taskId, "  ").prompt).toStartWith(`Pick up my engram task ${taskId}.`);
    expect(handoffPickUp("task_123", "x")).toBeNull();
    expect(handoffPickUp(undefined, "x")).toBeNull();
  });

  test("server instructions ask agents to show it", () => {
    expect(SERVER_INSTRUCTIONS).toContain("pickUp");
  });
});

describe("shared MCP reporting guidance", () => {
  test("teaches durable jobs and attempt identity before progress or reported attention", () => {
    for (const term of ["For substantive work", "find_tasks/resume_task", "start checkpoint_task", "omit taskId/expectedParent", 'trigger:"start"', "actual title/project", "objective and next", "taskId/checkpointId", "runId per attempt", "preserve it across resumes", "record_action", "currentStep", "expectedParent=last checkpointId", "whole record", 'trigger:"blocker"', "record.questions", "record.blockers", "remove resolved entries"]) {
      expect(SERVER_INSTRUCTIONS).toContain(term);
    }
    expect(SERVER_INSTRUCTIONS.indexOf("start checkpoint_task")).toBeLessThan(SERVER_INSTRUCTIONS.indexOf("record_action"));
    expect(SERVER_INSTRUCTIONS).toContain('trigger:"completed" closes the objective');
    expect(SERVER_INSTRUCTIONS).toContain("Failed attempts need not close it");
  });

  test("preserves native authority, write scopes, adapter ownership and factual outcomes", () => {
    for (const term of ["Discover available tools", "reporting requires write access", "Respect read-only scopes", "writes must not block work", "Reuse installed lifecycle adapter", "do not duplicate", "Without adapter-owned activity", "No timer reports/invented work", "Only known attempt results", "omit currentStep", "MCP/chat cannot approve native cards", "No universal reply channel", "never automatically replay uncertain memory writes", "Unconfirmed delivery: say not recorded"]) {
      expect(SERVER_INSTRUCTIONS).toContain(term);
    }
    expect(SERVER_INSTRUCTIONS).not.toContain("Refresh running work within 15 minutes");
    expect(SERVER_INSTRUCTIONS).not.toContain("approvals pair");
  });
});
