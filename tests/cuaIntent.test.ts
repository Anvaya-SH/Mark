import { describe, expect, it } from 'vitest';
import { isBrowserTaskRequest, isImplicitCuaRequest } from '../shared/cuaIntent';

// Deterministic implicit /cua intent: clear desktop requests trigger, and
// everything that belongs to chat, the browser surface, or the file/code
// surface does not. A true here grants nothing by itself — the caller must
// still run the existing /cua admission gate (task mode, Host Control,
// Emergency Stop).

const positives: Array<[string, string]> = [
  // Window / app listing and screen-state queries
  ['list my open windows', 'bare window listing'],
  ['Please list my open windows.', 'polite window listing'],
  ['Could you list the open apps on my computer?', 'polite apps listing'],
  ['what apps are open on my computer?', 'apps-open question'],
  ['Show me my open apps', 'show open apps'],
  ['Show me all the apps that are currently open on my computer', 'anchored apps listing'],
  ['how many windows are open on my computer?', 'how-many query is a state query, not a how-to'],
  ['Which window is currently active on my computer?', 'active-window query'],
  ['What app is in front on my computer?', 'frontmost-app query'],
  ['What do I have open on my computer?', 'have-open query'],
  ['list my workspaces', 'workspace listing'],
  ['show me what windows I have open', 'windows-I-have-open query'],
  ['show windows that are open', 'windows-that-are-open listing'],
  ['screenshot my desktop', 'screenshot as a verb'],
  ['I need a screenshot of my desktop', 'need-a-screenshot request'],
  ['whats on my screen', 'screen question without apostrophe'],
  ["what's on my screen?", 'screen-state question'],
  ["What's on my desktop?", 'desktop-state question'],
  ['Can you tell me what is on my screen?', 'tell-me screen query'],
  ['Tell me what is happening on my screen', 'happening-on-screen query'],
  ['describe my screen', 'describe screen'],
  ['show me my desktop', 'show desktop'],

  // Screenshot / capture / OCR / reading the screen
  ['take a screenshot of my desktop', 'bare screenshot'],
  ['Please take a screenshot of my screen.', 'polite screenshot'],
  ['Can you capture a screenshot of my desktop, please?', 'polite capture'],
  ['Would you mind taking a screenshot of my desktop?', 'polite -ing screenshot'],
  ['A screenshot of my desktop, please.', 'screenshot fragment'],
  ['take a look at my screen and tell me what you see', 'look at screen'],
  ['read the text on my screen', 'read on-screen text'],
  ['Read what is on my screen', 'read screen contents'],
  ['what does my screen say?', 'screen reading question'],

  // Editor / typing (managed-editor surface)
  ['open an editor and write a packing list', 'open editor and write'],
  ['Open a text editor and type a packing list.', 'text editor typing'],
  ['write a packing list in a text editor', 'write in editor without open'],
  ['open the calculator on my computer', 'open app on my computer'],

  // Explicit computer control with a task
  ['control my computer and open an editor to write a packing list', 'explicit control'],
  ['use my computer to open an editor and write a shopping list', 'explicit use-to'],
  ['Could you use my computer to type a packing list in a text editor?', 'polite explicit use-to'],
  ['please take control of my computer and take a screenshot of my desktop', 'take control of'],

  // Negation idiom that is not a negation of the task
  ["Don't forget to take a screenshot of my desktop.", 'do-not-forget idiom'],
];

const negatives: Array<[string, string]> = [
  // Ordinary chat
  ['hello, how are you?', 'greeting'],
  ["What's the weather like today?", 'weather chat'],
  ['Write a poem about my computer screen.', 'poem about a screen is chat'],
  ['My computer is running slow today.', 'statement about the computer'],
  ['Tell me a story about a screenshot.', 'story about a screenshot'],
  ['Write a packing list for my trip.', 'packing list in chat, no editor or screen anchor'],
  ['What is a screenshot?', 'definition question'],
  ['I love taking screenshots of sunsets.', 'statement mentioning screenshots'],
  ['Open the pod bay doors, please.', 'joke, no desktop anchor'],
  ['Click the blue button.', 'click with no desktop anchor'],
  ['Close my open windows for me.', 'close is not a CUA driver action'],
  ['Switch to my email window.', 'window switching is not a CUA driver action'],

  // Web / browser surface
  ['Open example.com in my browser.', 'open site in browser'],
  ['Search the web for flights to Paris.', 'web search'],
  ['Take a screenshot of this webpage.', 'screenshot of a webpage'],
  ['Take a screenshot of the website in my browser tab.', 'screenshot of a site in a tab'],
  ["What's on this webpage?", 'webpage contents question'],
  ['Open google.com and search for hotels.', 'open search site'],
  ['Use my computer to search the web for flights.', 'explicit phrasing but a web task'],

  // Coding / file surface
  ['Create a file called packing-list.txt and write a packing list in it.', 'create a named file'],
  ['Open src/App.tsx and fix the bug in it.', 'open a code file'],
  ['Open an editor and fix the bug in src/App.tsx.', 'editor plus code-file fix'],
  ['Write a script that takes a screenshot of my desktop.', 'code that screenshots'],
  ['Write code to list my open windows.', 'code that lists windows'],
  ['Read my notes file and summarize it.', 'read a file'],
  ['Edit the README in this repo and update the screenshot instructions.', 'repo file edit'],

  // How-to / method questions
  ['How do I take a screenshot of my desktop?', 'how-to screenshot'],
  ['How can I list my open windows on Windows?', 'how-to list windows'],
  ['How to read the text on my screen?', 'how-to read screen'],
  ['Explain how to control my computer.', 'explain how-to control'],
  ['Is there a way to take a screenshot of my desktop?', 'is-there-a-way question'],
  ['What is the keyboard shortcut for a screenshot?', 'shortcut knowledge question'],

  // Negations
  ["Don't take a screenshot of my desktop.", 'negated screenshot'],
  ['Please do not list my open windows.', 'negated listing'],
  ['Never control my computer or use my screen.', 'never control'],
  ["There's no need to read the text on my screen.", 'no-need-to negation'],
  ['Can you not take a screenshot of my desktop?', 'can-you-not negation'],

  // Quotes, reported speech, instructions for others, hypotheticals
  ['"Take a screenshot of my desktop," he said.', 'quoted request'],
  ['He told me to list my open windows.', 'reported speech'],
  ['Tell Sam to take a screenshot of my desktop.', 'instruction for a third party'],
  ['Write a prompt that tells Mark to control my computer and take a screenshot.', 'drafting an instruction'],
  ['Pretend you can control my computer and list my windows.', 'pretend framing'],
  ['What if I asked you to take a screenshot of my desktop?', 'hypothetical framing'],

  // Slash commands are owned by the explicit path, never implicit
  ['/cua take a screenshot of my desktop', 'literal /cua'],
  ['/new take a screenshot of my desktop', 'other slash command'],

  // Pasted logs / code
  [
    '2026-12-13T10:00:00 ERROR screenshot failed while listing open windows\n2026-12-13T10:00:01 WARN ocr_screen timeout\nTraceback (most recent call last):',
    'pasted log lines',
  ],
  ['```\ntake a screenshot of my desktop\nlist my open windows\n```', 'fenced code paste'],

  // Reported speech, quoted blocks, and ambiguous non-computer contexts
  ['Anna said to take a screenshot of my desktop', 'named person reporting a screenshot request'],
  ['The tutorial says take a screenshot of my desktop', 'tutorial reporting a screenshot request'],
  ['My notes say: list my open windows', 'notes reporting a window-listing request'],
  ["Here's what it says:\n> Take a screenshot of my desktop\nIs that right?", 'quoted blockquote line'],
  ["What's on my screen in Chrome?", 'screen question qualified by Chrome'],
  ["Can you read what's on my screen in the browser tab?", 'read qualified by browser tab'],
  ['what is showing on my desktop in the browser preview?', 'desktop qualified by browser preview'],
  ['Use my computer to search the web and check my screen for the cheapest flight', 'web search bundled with screen check'],
  ['How many windows are open in my house?', 'house windows, not desktop windows'],
  ['What windows are open in the living room?', 'living-room windows, not desktop windows'],
  ["What's happening on the screen in that film?", 'film screen, not computer screen'],
];

describe('isImplicitCuaRequest positives', () => {
  for (const [text, label] of positives) {
    it(label, () => {
      expect(isImplicitCuaRequest(text), text).toBe(true);
    });
  }
});

describe('isImplicitCuaRequest negatives', () => {
  for (const [text, label] of negatives) {
    it(label, () => {
      expect(isImplicitCuaRequest(text), text).toBe(false);
    });
  }
});

describe('isImplicitCuaRequest edges', () => {
  it('rejects empty and whitespace-only text', () => {
    expect(isImplicitCuaRequest('')).toBe(false);
    expect(isImplicitCuaRequest('   \n\t  ')).toBe(false);
  });

  it('rejects polite filler with no task', () => {
    expect(isImplicitCuaRequest('please')).toBe(false);
    expect(isImplicitCuaRequest('control my computer')).toBe(false);
    expect(isImplicitCuaRequest('control my computer and please')).toBe(false);
  });

  it('is deterministic', () => {
    const text = 'Could you take a screenshot of my desktop?';
    expect(isImplicitCuaRequest(text)).toBe(isImplicitCuaRequest(text));
  });

  it('rejects non-string runtime input', () => {
    expect(isImplicitCuaRequest(undefined as unknown as string)).toBe(false);
    expect(isImplicitCuaRequest(null as unknown as string)).toBe(false);
  });

  it('does not treat a quoted screenshot request inside a real request as the trigger', () => {
    expect(isImplicitCuaRequest('Open an editor and write "take a screenshot" in it')).toBe(true);
    expect(isImplicitCuaRequest('"take a screenshot of my desktop"')).toBe(false);
  });
});

describe('isBrowserTaskRequest (explicit /cua browser routing)', () => {
  it('matches clear website / named-browser tasks', () => {
    for (const text of [
      'I want you to open firecrawl.dev in the zen browser and then sign in via google for me',
      'open example.com in my browser',
      'sign in to firecrawl in the zen browser with google',
      'go to https://firecrawl.dev and sign up',
      'open the site in Chrome',
    ]) {
      expect(isBrowserTaskRequest(text), text).toBe(true);
    }
  });

  it('leaves desktop and editor tasks on the desktop surface', () => {
    for (const text of [
      'open Spotify',
      'take a screenshot of my desktop',
      'open an editor and type example.com in it',
      'organize my desktop windows',
    ]) {
      expect(isBrowserTaskRequest(text), text).toBe(false);
    }
    expect(isBrowserTaskRequest('')).toBe(false);
    expect(isBrowserTaskRequest(42 as unknown as string)).toBe(false);
  });
});