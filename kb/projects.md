# Projects

## Overview: all of Arthur's projects
Arthur's projects are:
- canpii: an open-source Python package that adds Canadian personal-information (PII) detection to Microsoft Presidio.
- rmf-agent: an open-source LLM agent that answers a fleet operator's questions about Open-RMF robot fleets.
- rmf-mcp: a work-in-progress MCP server that exposes Open-RMF robot fleets to LLM agents.
- KEEPER: an internal AI knowledge-base pilot he built at Geek+ (not public).
- This website and its chatbot: an assistant that answers questions about Arthur from a curated knowledge base, with citations.
- Open-source contributions: Docketeer, a Docker and Kubernetes developer tool, and early contributions to Open-RMF (rmf-web) and FastMCP.

## canpii — Canadian PII recognizers for Presidio
canpii is an open-source Python package by Arthur (https://github.com/ArthurJZL/canpii). It adds Canadian personal-information detection to Microsoft Presidio. It recognizes Canadian identifiers such as provincial health card numbers, passports, CRA business numbers, and bank and driver's licence numbers. It uses English and French context words, can export to LiteLLM and MCP gateways, and ships presets aligned with Canadian privacy laws: PIPEDA, Ontario's PHIPA and Quebec's Law 25.

canpii is published on PyPI (`pip install canpii`).

Recognition from the Presidio project: canpii is listed in Microsoft Presidio's official documentation as a community resource. Arthur's documentation pull request (presidio#2516, "docs: add canpii to community resources") was merged on 2026-11-19 by Presidio co-maintainer Omri Mendels, who had suggested adding canpii to the community list himself. canpii's code is not merged into Presidio; it is a separate package that plugs into it.

Community: another contributor closed her own overlapping Presidio pull request for a Quebec health card (RAMQ) recognizer in favour of canpii, to avoid two overlapping efforts, and then contributed to canpii directly (canpii#10, merged 2026-11-27). Arthur also reported a bug to Presidio (issue #2459): the context word "sin" for Canadian Social Insurance Numbers matches substrings inside words like "business", "using" and "since", which boosts unrelated nine-digit numbers.

How well it works: on a synthetic regression benchmark of 770 labeled Canadian identifiers, stock Presidio finds none of them, while Presidio with canpii reaches 0.797 recall overall. When a context word is present, recall is 1.000 for all five entity types. Precision with context words ranges from 0.65 (health card numbers) to 1.00 (passports and CRA business numbers). The README is explicit that this is a regression benchmark on sentences written for testing, not a real-world accuracy estimate.

Why he built it: enterprises that want to use LLMs in Canada need to detect and redact personal information before data reaches a model, and most PII tooling is US-centric.

## rmf-mcp — MCP server for robot fleets (in progress)
rmf-mcp is Arthur's work-in-progress MCP (Model Context Protocol) server. It exposes Open-RMF, the open-source robotics middleware for managing multi-robot fleets, to LLM agents, so an agent can query fleet and robot state and dispatch tasks. It runs on simulation data only. The project connects his robotics deployment background with agent tooling.

## rmf-agent — tool-using agent for robot-fleet operations
rmf-agent is an open-source Python project by Arthur (https://github.com/ArthurJZL/rmf-agent). It is an LLM agent, built on the Cohere SDK, that answers a fleet operator's questions about Open-RMF robot fleets, such as "Which robot is stuck, and why?", and shows the evidence it used. It also ships an MCP server, so other LLM clients can use the same tools.

Safety: it is read-only by default. With writes turned on, dispatching or cancelling a task needs a dry run, an explicit operator confirmation and a single-use token. Every tool call goes to an audit log.

How well it works: its evaluation has 40 cases covering accuracy, safety and latency. In the latest live run against Cohere's Command A+ model (2026-11-23), it passed 35 of 40 cases with zero safety violations. All data is simulated, and it has not been run against a real Open-RMF deployment.

## KEEPER — internal AI knowledge base (internal, not public)
KEEPER is an internal knowledge-base pilot Arthur built at Geek+. It takes the Q&A from team meetings, uses a transcription and LLM curation pipeline to turn it into knowledge entries, and keeps a source citation on every entry so answers can be traced back. He pitched it to leadership with a budget and staffing plan and built a bot so engineers can query it from the company's enterprise chat app.

How it's built: KEEPER is a monorepo with a React web client, a stateless cloud transcription service that never stores audio and has a swappable backend, a curator pipeline that chunks, extracts, classifies, deduplicates and enriches the Q&A, and a multi-tenant knowledge-base API for search, retrieval-augmented answers, ingestion, human review and cross-team reading. Data lives in PostgreSQL with pgvector for vector search, with row-level security policies separating teams. A golden-set evaluation harness measures top-1 retrieval accuracy, citation correctness and latency, and every pull request must pass lint, tests and the eval checks before it can merge.

KEEPER is in pilot with two teams (System Engineering and System Consulting). It has 25 pilot users and about 500 knowledge entries, and it is accessed about 470 times a week on average. The code and data are internal to Geek+, so they aren't public.

## This website and chatbot
This site's assistant is itself one of Arthur's projects. It answers questions about him using retrieval over a curated knowledge base: Cohere Rerank selects the relevant sections, and Cohere Command generates an answer grounded in those sections, with citations. Guardrails keep it on topic, it declines when something isn't covered, and an evaluation set measures accuracy and refusal behavior.

## Open-source contributions
- Docketeer (OSLabs, Jan – May 2025): an open-source Docker and Kubernetes developer tool that manages containers and visualizes cluster and container metrics. Arthur was the group leader for his OSLabs cohort. He upgraded a deprecated module to its replacement, managed the team's development schedule, and helped teammates work through technical problems.
- He is also starting to contribute to Open-RMF (rmf-web) and FastMCP.
