---
title: EcoHealth Lens API
emoji: 🌿
colorFrom: green
colorTo: blue
sdk: docker
app_port: 7860
pinned: false
short_description: Health and eco scores for Amazon India products
---

# EcoHealth Lens API

The backend of the EcoHealth Lens Chrome extension. It scores Amazon India
products for health and eco impact, and reads pack labels with PaddleOCR on
this Space's CPU.

This Space is deployed from `backend/` in the project's GitHub repository by
its Backend CI workflow. Change the code there: files edited here are replaced
on the next deploy.

- `GET /v1/health`: health check
