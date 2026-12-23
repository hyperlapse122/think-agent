# ADR 3. Back Think's soul and memory blocks with R2 and Second Brain

Status: accepted, 2026-12-23.

## Decision

Think renders labelled context blocks into the prompt and gives the model `set_context` and `search_context` for them. The agent uses three blocks.

| Block | Source | The model can |
| --- | --- | --- |
| `soul` | `SOUL.md` in R2 | Read and rewrite it |
| `memory` | Second Brain: the titles of all standing preferences | Read them, and search all notes |
| `recalled` | Second Brain: notes that fit the latest message and that the model has not seen | Read them |

All three use `whenChanged: "remind"`. Think appends a changed block after the user's message, and what the model was already sent stays the same.

## Why the memory block is not writable

`set_context` turns an entry's title into a key and replaces the entry with that key. In `agents` 0.37.1 the key keeps only `a-z` and `0-9`. "T3 코드 결정" and "T3 배포 일정" both become `t3`, and "커피 선호 2026" and "여행 계획 2026" both become `2026`. A save through it would replace an unrelated note. It also has no field for a workspace, a kind or a due date. So the model saves with Second Brain's `remember`, which keeps all of them.

## Why recall moved out of the system prompt

Before, each message's notes were added to the end of the system prompt. That changed the prompt's start on every turn, so the provider could not reuse its cache for the conversation behind it. The test "adds to the prompt without changing what the model was already sent" failed on the old code.

A change to earlier content costs more than the cache. Claude Sonnet 5.6 ties its thinking to everything before it, and [drops or rejects thinking whose prefix changed](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks). That also rules out notes that are sent with one request only: the next request would lack them. So notes are appended, and they stay.

Appended notes add up, and `compactAfter` counts only the stored messages. Two limits bound them. A note that the model already has is not added again. Once the added blocks pass 40,000 characters, the agent calls Think's `refreshSystemPrompt()` after the turn. The next message then starts from a new snapshot without the old additions. That changes the prefix once.

## Why preferences are listed by title

A search for "the user's preferences" returned 16 of 20 preference notes in the owner's workspace, and only 9 of them fit whole. `list_recent` returns all of them, in a stable order, as one line each. The model reads a note with `get` when it needs the text.

## Why SOUL.md needs no approval

The owner asked for a file that the agent can change. Skills need a review, but a review of each change in tone would be in the way. Three limits replace it: only a run that the owner started can write, the owner gets a message about each change, and `/soul undo` restores the text before it. A page that the agent reads during such a run can still talk it into a change. The message is what reveals that.

A write names the revision that was last read for the model. If another conversation changed the file since then, the write is refused. A model step that is retried can have read a newer file than the one it answers from, so this is not a guarantee. The replaced text stays under `history/` in any case.

## Not done

The agent does not extract memories from a conversation on its own after a turn. That needs one more model call each time, and what a web page says could end up as a trusted note.
