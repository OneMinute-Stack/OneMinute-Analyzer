<div align="center">
  <a href="https://www.oneminutestack.com/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/One-Minute-Stack/OneMinute-Analyzer/master/assets/oneminute-analyzer-dark.svg">
      <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/One-Minute-Stack/OneMinute-Analyzer/master/assets/oneminute-analyzer-light.svg">
      <img src="https://raw.githubusercontent.com/One-Minute-Stack/OneMinute-Analyzer/master/assets/oneminute-analyzer-light.svg" alt="OneMinute Analyzer" width="420">
    </picture>
  </a>

  <p><strong>AI writes your code. Now understand what it actually wrote.</strong></p>

  <p>A free, open-source developer tool for Codex and Claude Code.</p>

  <p>
    <a href="https://www.npmjs.com/package/oneminute-analyzer"><img src="https://img.shields.io/npm/v/oneminute-analyzer?style=flat-square&amp;color=10b981" alt="npm version"></a>
    <a href="https://github.com/One-Minute-Stack/OneMinute-Analyzer/stargazers"><img src="https://img.shields.io/github/stars/One-Minute-Stack/OneMinute-Analyzer?style=flat-square&amp;color=10b981" alt="GitHub stars"></a>
    <a href="https://github.com/One-Minute-Stack/OneMinute-Analyzer/blob/master/LICENSE"><img src="https://img.shields.io/badge/license-MIT-10b981?style=flat-square" alt="MIT license"></a>
    <a href="https://github.com/One-Minute-Stack/OneMinute-Analyzer/blob/master/SETUP.md"><img src="https://img.shields.io/badge/Codex-supported-475569?style=flat-square" alt="Codex supported"></a>
    <a href="https://github.com/One-Minute-Stack/OneMinute-Analyzer/blob/master/SETUP.md"><img src="https://img.shields.io/badge/Claude_Code-supported-d97757?style=flat-square&amp;logo=claude&amp;logoColor=white" alt="Claude Code supported"></a>
    <a href="#your-code-belongs-to-you"><img src="https://img.shields.io/badge/local--first-10b981?style=flat-square" alt="Local-first"></a>
  </p>

  <p>Your AI agents understand your codebase while they're working on it. But what happens when you start a new conversation? And more importantly, how much do you actually understand about the code they're writing for you?</p>

  <p>We built OneMinute Analyzer to solve both of these problems.</p>

  <p>
    <a href="https://github.com/One-Minute-Stack/OneMinute-Analyzer/blob/master/SETUP.md">Setup guide</a> ·
    <a href="#one-project-two-kinds-of-intelligence">Features</a> ·
    <a href="https://www.oneminutestack.com/">Website</a>
  </p>
</div>

Open a terminal inside your project and run:

```bash
npx oneminute-analyzer init
```

> **Note**
> **Already paying for Codex or Claude Code? That's all you need.**
>
> OneMinute Analyzer uses lightweight AI models and focused code context to keep token consumption low. No additional OneMinute Analyzer subscription required.

![OneMinute Analyzer in action](https://raw.githubusercontent.com/One-Minute-Stack/OneMinute-Analyzer/master/assets/1.gif)

## Why did we build this?

AI agents write code faster than we can comfortably review it. A simple request can result in hundreds of lines of changes across multiple files.

Now imagine your AI agent gets stuck on a bug. How are you supposed to fix something if you don't understand how it works?

As engineers, we shouldn't lose control over our own projects just because we're using AI to build them.

At the same time, our AI agents often need to rediscover how different parts of our application work. Why should they repeatedly figure out something they already understood yesterday?

We wanted to build a system that helps both developers and AI agents understand the same codebase.

That's OneMinute Analyzer.

## One project. Two kinds of intelligence.

### 1. Intelligence for your AI agents

Before using any AI model, OneMinute Analyzer analyzes your project locally using AST parsing and symbol resolution.

It builds a relationship graph connecting your files, functions, classes, imports, and supported dependencies.

But we don't stop there.

OneMinute Analyzer also maintains a persistent knowledge layer where AI agents can save what they've learned about your application, along with references to the actual source code.

Let's say your agent understands how your application's payment system works today. That knowledge can be saved and retrieved by another agent tomorrow through MCP.

And if the code supporting that knowledge changes, OneMinute Analyzer can identify that it needs to be reviewed.

Your agents can search implementations, follow dependencies, retrieve relevant source code, and discover potentially affected parts of your application.

The graph stays updated as you work, without requiring AI inference to maintain its structural relationships.

### 2. Intelligence for you

Every time you give your AI agent a coding request, OneMinute Analyzer observes the code changes and associates them with that request when sufficient tracking evidence is available.

Once the agent finishes, you can explore a visual explanation of what changed.

Not just which lines were added or removed, but what those changes actually mean for your application.

See how your application worked before the request and how it works afterward.

Want to see the actual implementation? Click **See Changes**.

## Don't understand something? Just ask.

You shouldn't need to copy a function into another chatbot, explain your project again, and hope the model understands what you're talking about.

Select any piece of code, click **Ask clarification**, and ask whatever you want.

Or simply ask a question about your application's behavior:

- What happens if a customer removes a product after applying a coupon?
- Why are we validating this information twice?
- Will this data disappear when I refresh the page?
- How does this function actually work?

OneMinute Analyzer uses the available project knowledge and relevant source code to help answer your questions.

Whether you're an experienced engineer or someone learning programming while building with AI, the goal is the same: **understand what you're building.**

![Ask OneMinute Analyzer about your code](https://raw.githubusercontent.com/One-Minute-Stack/OneMinute-Analyzer/master/assets/2.gif)

## How many tokens did it actually take to build your project?

We were curious about this too.

Coding agents usually provide usage information at different levels, but we wanted to understand how much AI consumption was associated with an individual project.

So we built token observability directly into OneMinute Analyzer.

Explore recorded input and output tokens, cached input, model usage, and development activity over time.

You can even see how many tokens OneMinute Analyzer itself consumed, separately from your coding agents.

![Project-level token consumption](https://raw.githubusercontent.com/One-Minute-Stack/OneMinute-Analyzer/master/assets/3.png)

Missing usage information is reported as unavailable rather than counted as zero.

## How does it work?

OneMinute Analyzer combines several engineering concepts:

- AST parsing and cross-file symbol resolution.
- Persistent, incrementally updated relationship graphs.
- Structural community detection.
- Local code revision tracking and historical snapshots.
- Native coding agent hooks and session observation.
- Evidence-backed project knowledge through MCP.
- Context retrieval and lightweight model inference.

Most of the work happens programmatically on your device. We use AI where it makes sense: understanding and explaining code.

We're not sending your entire codebase to an LLM every time you ask a question.

## Getting started

You'll need Node.js 20.19 or newer and npm.

Run the following command inside your project:

```bash
npx oneminute-analyzer init
```

Connect your supported AI account, approve the required agent integrations if prompted, and continue coding as usual.

You don't need to change your IDE or replace your favorite coding agent.

Read the [setup guide](https://github.com/One-Minute-Stack/OneMinute-Analyzer/blob/master/SETUP.md) for detailed installation instructions, supported agent versions, account connections, and troubleshooting.

## Your code belongs to you

OneMinute Analyzer is local-first.

Code tracking, historical revisions, graph construction, project indexing, and local storage happen on your machine.

When AI explanations are requested, or autOneMinute Analyzertic explanations are enabled, relevant code context is sent to your connected AI provider. Your provider's existing usage limits still apply.

You can disable agent access to OneMinute Analyzer's project intelligence without disabling code tracking.

JavaScript and TypeScript retain compiler-based intelligence. Lazy Tree-sitter packs add structural coverage for Rust, Python, Go, Java, C, C++, C#, Ruby, PHP and Bash, with qualified Tauri IPC links between TypeScript and Rust. Other languages can be added through declarative packs; deeper semantic resolution is optional. See [coverage and evidence guarantees](docs/language-extraction.md).

The current graph is separate from retained request history. See [storage guardrails](docs/storage-guardrails.md) for semantic version limits, usage receipt retention, preserved evidence and per-process memory behavior.

## Let's fix vibe coding.

We don't think developers should stop using AI to write code.

We think developers should stop losing control over the software they're building with AI.

OneMinute Analyzer is our attempt to make AI-assisted development a little more understandable, transparent, and enjoyable.

If you believe in the same idea, give the repository a ⭐, try OneMinute Analyzer in your own project, and tell us what we can improve.

## License

[MIT License](https://github.com/One-Minute-Stack/OneMinute-Analyzer/blob/master/LICENSE). Third-party notices are included where applicable.

Built with ❤️ by [OneMinute Stack](https://www.oneminutestack.com/).
