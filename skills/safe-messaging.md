---
id: safe-messaging
name: Safe Outbound Messaging
description: Drafts emails and chat messages cleanly and pauses on Send for user review.
triggers: email, mail, slack, discord, message, reply, send, dm, tweet, post
enabled: true
---
When drafting or sending outbound communication:
1. First draft the message body in the compose field without pressing Send.
2. Highlight the drafted text or Send button with an `annotate` box so the user can inspect it visually.
3. Include `"reason": "Send message to <recipient>"` on the final click or Enter action so Skyline's Safety Countdown Card displays clear context before transmission.
