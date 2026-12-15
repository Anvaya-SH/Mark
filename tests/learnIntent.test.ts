import { describe, expect, it } from 'vitest';
import { isExactLearnCommand, matchWorkflowExecutionIntent, parseLearnCommand } from '../shared/learnIntent';
import type {
  LearnRecordingState,
  LearnedWorkflow,
  LearnedWorkflowStep,
  TaskRun,
} from '../shared/types';

// Deterministic /learn parsing and workflow-execution intent: bare /learn
// opens learn mode, /learn <text> carries instructions, and only a clear,
// direct request naming a workflow ("run the Client Response workflow for
// Acme") matches implicitly. Ordinary chat, CUA requests, questions,
// negations, reported speech, and pasted logs never match. A true here
// grants nothing by itself — resolving the query against saved workflows
// and running one is the caller's job.

describe('learned workflow contracts', () => {
  it('exposes the learned workflow shapes', () => {
    const step: LearnedWorkflowStep = {
      id: 'step-1',
      kind: 'fill_secret',
      label: 'Fill password',
      target: {
        role: 'textbox',
        name: 'Password',
        testId: 'password',
        tagName: 'INPUT',
        x: 10,
        y: 20,
        viewport: { width: 1280, height: 800 },
      },
      secretHint: 'password',
      timestamp: 1,
    };
    const workflow: LearnedWorkflow = {
      id: 'wf-1',
      name: 'Client Response',
      slug: 'client-response',
      aliases: ['reply to client'],
      description: 'Draft and send a client reply',
      source: 'mixed',
      instructions: 'Reply to the client',
      steps: [step],
      parameters: ['client'],
      createdAt: 1,
      updatedAt: 2,
      lastRunAt: null,
      runCount: 0,
    };
    const recording: LearnRecordingState = {
      active: true,
      sessionId: 'session-1',
      startedAt: 1,
      tabId: 'tab-1',
      stepCount: 1,
      steps: [step],
      pausedForVerification: false,
      error: null,
    };
    expect(workflow.steps).toEqual([step]);
    expect(workflow.source).toBe('mixed');
    expect(recording.steps[0].kind).toBe('fill_secret');
    expect(recording.sessionId).toBe('session-1');
  });

  it('carries optional learned-workflow provenance on TaskRun', () => {
    const run: TaskRun = {
      id: 'run-1',
      conversationId: 'conv-1',
      status: 'running',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      userMessageId: 'msg-1',
      workflowId: 'wf-1',
      workflowName: 'Client Response',
    };
    expect(run.workflowId).toBe('wf-1');
    expect(run.workflowName).toBe('Client Response');
  });
});

describe('parseLearnCommand', () => {
  const bare: Array<[string, string]> = [
    ['/learn', 'exact bare command'],
    ['  /learn  ', 'whitespace-trimmed'],
    ['/LEARN', 'uppercase'],
    ['/Learn\t', 'mixed case with trailing tab'],
  ];
  for (const [text, label] of bare) {
    it(`bare: ${label}`, () => {
      expect(parseLearnCommand(text)).toEqual({ isLearn: true, bare: true, literal: '' });
    });
  }

  const withLiteral: Array<[string, string, string]> = [
    ['/learn invoice follow-ups', 'invoice follow-ups', 'single instruction'],
    ['/LEARN Client Response for Acme', 'Client Response for Acme', 'uppercase with instructions'],
    ['/learn   spaced   out  ', 'spaced   out', 'leading/trailing space trimmed, interior kept'],
    ['/learn\nfirst line\nsecond line', 'first line\nsecond line', 'multi-line instructions'],
  ];
  for (const [text, literal, label] of withLiteral) {
    it(`literal: ${label}`, () => {
      expect(parseLearnCommand(text)).toEqual({ isLearn: true, bare: false, literal });
    });
  }

  const notLearn: Array<[string, string]> = [
    ['/learning foo', 'learning is a different word'],
    ['/learnfoo', 'learnfoo has no word boundary'],
    ['/learn2', 'learn2 has no word boundary'],
    ['/ learn', 'slash separated from learn'],
    ['please /learn', 'command not at the start'],
    ['learn from the demo', 'no slash'],
    ['', 'empty'],
    ['   ', 'whitespace only'],
    ['/', 'slash only'],
  ];
  for (const [text, label] of notLearn) {
    it(`not learn: ${label}`, () => {
      expect(parseLearnCommand(text)).toEqual({ isLearn: false, bare: false, literal: '' });
    });
  }
});

describe('isExactLearnCommand', () => {
  const exact: Array<[string, string]> = [
    ['/learn', 'exact'],
    [' /LEARN ', 'trimmed uppercase'],
    ['/learn\n', 'trailing newline'],
  ];
  for (const [text, label] of exact) {
    it(`true: ${label}`, () => {
      expect(isExactLearnCommand(text)).toBe(true);
    });
  }

  const notExact: Array<[string, string]> = [
    ['/learn foo', 'with instructions'],
    ['/learning', 'different word'],
    ['', 'empty'],
    ['learn', 'no slash'],
  ];
  for (const [text, label] of notExact) {
    it(`false: ${label}`, () => {
      expect(isExactLearnCommand(text)).toBe(false);
    });
  }
});

describe('matchWorkflowExecutionIntent positives', () => {
  const positives: Array<[string, string, string]> = [
    ['execute the Client Response workflow', 'Client Response', ''],
    ['run Video Creation workflow', 'Video Creation', ''],
    ['run my Client Response workflow for Acme', 'Client Response', 'for Acme'],
    ['execute Client Response workflow with client John', 'Client Response', 'with client John'],
    ['please run the Daily Outreach workflow', 'Daily Outreach', ''],
    ['do the Client Response workflow', 'Client Response', ''],
    ['use the Video Creation workflow to make a clip', 'Video Creation', 'to make a clip'],
    ['execute workflow Client Response', 'Client Response', ''],
    ['run workflow Video Creation', 'Video Creation', ''],
    ['execute workflow Client Response for Acme', 'Client Response', 'for Acme'],
    ['run workflow the Daily Outreach workflow', 'Daily Outreach', ''],
    ['run the Cleanup workflow', 'Cleanup', ''],
    ['start the Daily Outreach workflow', 'Daily Outreach', ''],
    ['Please execute my Daily Outreach workflow.', 'Daily Outreach', ''],
    ['Could you run the Video Creation workflow to make a clip?', 'Video Creation', 'to make a clip'],
    ['Would you mind running the Daily Outreach workflow?', 'Daily Outreach', ''],
    ["Don't forget to run the Client Response workflow", 'Client Response', ''],
    ['Kindly run the Daily Outreach workflow for Acme please', 'Daily Outreach', 'for Acme please'],
    ['run the Client Response workflow please', 'Client Response', ''],
    ['I need you to execute the Client Response workflow with client John', 'Client Response', 'with client John'],
  ];
  for (const [text, query, args] of positives) {
    it(`matches "${text}"`, () => {
      expect(matchWorkflowExecutionIntent(text)).toEqual({ matched: true, query, args });
    });
  }
});

describe('matchWorkflowExecutionIntent negatives', () => {
  const negatives: Array<[string, string]> = [
    ['', 'empty'],
    ['   ', 'whitespace only'],
    ['/learn Client Response', 'slash command'],
    ['/run the Client Response workflow', 'leading slash command'],
    ['> run the Client Response workflow', 'leading quote marker'],
    ['"run the Client Response workflow"', 'whole request quoted'],
    ["'run the Client Response workflow'", 'single-quoted request'],
    ['Please run the "Client Response" workflow.', 'workflow name quoted'],
    ['How do I execute the Client Response workflow?', 'how-to question'],
    ['What is the Video Creation workflow?', 'what-is question'],
    ['Which workflow should I run, the Client Response workflow?', 'which-workflow question'],
    ['Should I run the Client Response workflow?', 'should-I question'],
    ['Is there a way to run the Client Response workflow?', 'is-there-a-way question'],
    ['Explain how to execute the Client Response workflow.', 'explain how-to'],
    ['Tell me about the Video Creation workflow.', 'tell-me-about'],
    ['Describe the Daily Outreach workflow, please.', 'describe request'],
    ["don't run the Client Response workflow", 'negated run'],
    ['do not execute the Client Response workflow', 'do-not execute'],
    ['never run the Client Response workflow', 'never run'],
    ["please don't execute the Client Response workflow", 'polite negation'],
    ['Anna said to run the Client Response workflow', 'reported speech, named person'],
    ['She told me to execute the Client Response workflow', 'reported speech, pronoun'],
    ['He said run the Client Response workflow.', 'reported speech, stated'],
    ['if I execute the Client Response workflow, what happens?', 'hypothetical if'],
    ['What if you run the Client Response workflow?', 'what-if hypothetical'],
    ['Imagine you run the Client Response workflow tomorrow.', 'imagine hypothetical'],
    ['Write a script to run the Client Response workflow.', 'meta script-writing request'],
    ['run tests', 'generic run, no workflow marker'],
    ['execute this script', 'generic execute, no workflow marker'],
    ['play my liked songs', 'play request, no workflow marker'],
    ['list my open windows', 'CUA window listing, no workflow marker'],
    ['take a screenshot of my desktop', 'CUA screenshot, no workflow marker'],
    ['open an editor and type hello in it', 'CUA editor task, no workflow marker'],
    ['run the tests', 'generic tests, no workflow marker'],
    ['execute this workflow', 'no workflow name'],
    ['run the workflow', 'determiner only, no workflow name'],
    ['run workflow', 'marker only, no workflow name'],
    ['execute the workflow for Acme', 'args but no workflow name'],
    ['I use the Video Creation workflow every day.', 'statement about using a workflow'],
    ['I run the Daily Outreach workflow every morning.', 'statement about running a workflow'],
    ['Running the Client Response workflow takes an hour.', 'gerund statement'],
    ['She runs the Client Response workflow daily.', 'third-person statement'],
    ['const result = execute("the Client Response workflow")', 'code with quoted trigger'],
  ];
  for (const [text, label] of negatives) {
    it(`no match: ${label}`, () => {
      expect(matchWorkflowExecutionIntent(text)).toEqual({ matched: false, query: '', args: '' });
    });
  }

  it('no match: pasted multi-line log', () => {
    const log = [
      'run the Client Response workflow',
      '2026-01-01T10:00:00Z ERROR something failed',
      '2026-01-01T10:00:01Z INFO retrying',
      '2026-01-01T10:00:02Z ERROR failed again',
    ].join('\n');
    expect(matchWorkflowExecutionIntent(log)).toEqual({ matched: false, query: '', args: '' });
  });

  it('no match: pasted code fence', () => {
    const code = ['```', 'run the Client Response workflow', '```'].join('\n');
    expect(matchWorkflowExecutionIntent(code)).toEqual({ matched: false, query: '', args: '' });
  });
});