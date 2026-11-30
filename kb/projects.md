# Projects

## canpii — Canadian PII recognizers for Presidio
canpii is an open-source Python package by Arthur (https://github.com/ArthurJZL/canpii). It adds Canadian personal-information detection to Microsoft Presidio. It recognizes Canadian identifiers such as provincial health card numbers, passports, CRA business numbers, and bank and driver's licence numbers. It uses English and French context words, can export to LiteLLM and MCP gateways, and ships presets aligned with Canadian privacy laws: PIPEDA, Ontario's PHIPA and Quebec's Law 25.

Why he built it: enterprises that want to use LLMs in Canada need to detect and redact personal information before data reaches a model, and most PII tooling is US-centric.

## rmf-mcp — MCP server for robot fleets (in progress)
rmf-mcp is Arthur's work-in-progress MCP (Model Context Protocol) server. It exposes Open-RMF, the open-source robotics middleware for managing multi-robot fleets, to LLM agents, so an agent can query fleet and robot state and dispatch tasks. It runs on simulation data only. The project connects his robotics deployment background with agent tooling.

## KEEPER — internal AI knowledge base (internal, not public)
KEEPER is an internal knowledge-base pilot Arthur built at Geek+. It takes the Q&A from team meetings, uses a transcription and LLM curation pipeline to turn it into knowledge entries, and keeps a source citation on every entry so answers can be traced back. He took it to a pilot-ready stage, pitched it to leadership with a budget and staffing plan, and built a bot so engineers can query it from the company's enterprise chat app. The code and data are internal to Geek+, so they aren't public.

## This website and chatbot
This site's assistant is itself one of Arthur's projects. It answers questions about him using retrieval over a curated knowledge base: Cohere Rerank selects the relevant sections, and Cohere Command generates an answer grounded in those sections, with citations. Guardrails keep it on topic, it declines when something isn't covered, and an evaluation set measures accuracy and refusal behavior.

## Open-source contributions
- Docketeer (OSLabs, Jan – May 2025): Arthur worked on this open-source Docker and Kubernetes developer tool, which manages containers and visualizes cluster and container metrics, as part of the OSLabs open-source program.
- He is also starting to contribute to Open-RMF (rmf-web) and FastMCP.
