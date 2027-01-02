# Using meshcore-station

For people. [Set it up](../README.md#set-up) and [connect a radio](radios.md) first. Programs and AI agents: see
[AGENTS.md](../AGENTS.md).

The pictures show made-up names and messages.

## Open the page

<http://localhost:8083>, or the server's address if you set `WEB_BIND`. It has four tabs: **Messages**, **Radio**,
**Repeaters** and **Log**.

## Chat

![A channel conversation](images/chat-channel.png)

1. Choose a channel, person or room on the left. **«** folds that column away and **»** brings it back.
2. Type, and press **Send**. The counter shows how much room is left.
3. **Reply** at the top of a message puts the sender's name in front of yours. **Details** shows that message in the log.

A channel message ends at **Sent**, because nobody confirms it. A message to one person ends at **Delivered** when
their radio confirms it; **Not confirmed** may still have arrived.

![A conversation with one person](images/chat-direct.png)

If messages to one person stop arriving, the saved route may be out of date. **Clear path** makes the next message
go out as a flood, which finds a new route. Clearing transmits nothing.

To join a channel or add a contact, use the **Radio** tab: see [Radios](radios.md#join-and-leave-channels).

## Control a repeater

You need the repeater's password, and the repeater among your radio's contacts.

1. Open **Repeaters** and choose it. If the page asks for a password of its own, that is `REPEATER_PASSWORD` from `.env`.
2. Enter the repeater's password and log in. The guest password only allows looking.
3. **Status**, **Neighbours** and **Telemetry** ask the repeater and show the answers.

![Status and neighbours of a repeater](images/repeater-status.png)

With the admin password you can also send adverts, set its clock, restart it, change its settings or its password,
and type commands. Press **Read the settings**, change what you want, and press **Save the changes**.

![Settings and commands of a repeater](images/repeater-settings.png)

Every request goes over the air, so an answer takes a while. **Be careful** with frequency, transmit power and
repeating: a wrong value can put the repeater out of reach until someone connects to it by USB. More in
[Radios](radios.md#manage-repeaters).

## Log

Everything your radio heard, newest first. Search it, or show only messages or adverts.

## When something does not work

See [Troubleshooting](troubleshooting.md).
