# Use an AI agent with MyaStudio

MyaStudio gives your own assistant tools over the [Model Context Protocol](https://modelcontextprotocol.io/docs/sdk) and a local command line. It requires no model account in Studio. Your agent may send tool results and frames to its provider.

![Setting up a connection that can create drafts from Last Signal](screenshots/agents.png)

## Pair an assistant

1. After updating the checkout, run `npm ci` and `npm start` with Node.js 22.9 or newer. Open [Studio](http://127.0.0.1:3000/) on the same computer.
2. Choose **AI agents** in the library or the sparkle button in the desktop editor. Name the connection and choose a movie. **All movies** includes future projects.
3. Select **Read only** for reviews. **Create drafts** also allows editing independent copies. Optionally enable video imports from the shared inbox.
4. Click **Create connection**. In the agent's private MCP settings, add the generated **myastudio** entry to the existing **mcpServers** object. For [Codex](https://developers.openai.com/codex/mcp/), choose **Codex · TOML** and add the generated tables to the local configuration.
5. Keep Studio running and reconnect the client. Ask it to call `studio_status`. **Connections** shows when the connection was last used. Clients with short timeouts may need longer for FFmpeg jobs.

**Copy the configuration before closing the dialog.** It contains a token shown once. Keep it out of prompts, source control, screenshots and logs. Revoke a lost connection and pair again. Revocation blocks future calls. A render already running may still finish.

## Try a task

> Review my movie without editing it. Trace every reachable route. List decisions that depend on flags and show me where a viewer could get stuck. Tell me if any routes were skipped.

> Make a draft from The Two Doors. Keep both endings. Pick a thumbnail from each destination and put an on-screen hotspot over each door. Check both routes and give me the preview link.

> Use the videos in my agent inbox. Find shot changes, show me the frames you chose, cut an opening and two endings, then add a timed choice. Leave the draft open for feedback.

> Use my supplied transcript to time captions. Render the shortest complete route in 9:16 into the draft's Media panel. Submit the draft for review.

In **Drafts**, preview the agent's work. **Take over** stops further agent edits to the copy. After the agent submits a draft, review its summary and open the movie to continue editing or publish. **Activity** shows the latest 40 completed requests without arguments or images. The database retains up to 300 activity entries.

## Tools

| Task | Tools |
| --- | --- |
| Discover movies and revisions | `studio_status`, `list_movies`, `inspect_movie` |
| Inspect footage and captions | `inspect_video`, `view_frames`, `read_captions` |
| Plan and test a story | `suggest_story`, `check_story`, `explore_paths`, `choice_stats` |
| Create and edit a copy | `create_draft`, `update_movie` |
| Import approved videos | `list_inbox`, `import_video` |
| Assemble and place shots | `cut_clip`, `add_scene`, `update_scene` |
| Design decisions, discoveries and artwork | `set_choices`, `tune_choice`, `set_moments`, `set_thumbnail` |
| Caption, render and hand off | `set_captions`, `render_path`, `submit_draft` |

Enabling imports creates **agent-inbox** in the checkout. All inbox-enabled connections can see its top-level videos, regardless of movie scope. Put only approved footage there. Imports copy videos up to 5 GB each. Arbitrary paths and URLs are unavailable.

### Editing workflow

- Inspect the intended movie and use the returned IDs. Create a draft from a source ID, a sample (`doors` or `signal`), or just a title for an empty project. A copy gets new IDs. Lists accept `offset` and `limit`.
- Each edit takes the draft's `projectId` and latest `revision`. Work sequentially. On conflict or timeout, inspect again before retrying. Avoid editing a draft simultaneously in the browser.
- Times are seconds relative to the selected source or scene. Request up to four JPEGs with `view_frames`. The offline outline helper needs at least three usable clips. The bridge does not transcribe speech or generate footage.
- Set `bin` to keep a cut in Clips, then place it with `add_scene`. Set `startSceneId` for a blank project and mark the endings. Use `tune_choice` for one answer, or `set_choices` to replace a scene's decisions. Refresh choice IDs after saving. Menu styles are `video`, `posters`, `minimal` and `hotspots`. Pin coordinates are percentages from 4 to 96.
- Run `check_story` and `explore_paths`. Report missing endings, unseen choices and any `limited` result. Check visual quality in the player. `render_path` adds an MP4 to Media. `submit_draft` locks agent editing and records the handoff summary. The owner publishes in Studio.

### Add optional discoveries

Ask your assistant to “Find a clear frame before the first decision. Add a collectible clue there, then link a behind-the-scenes clip later in the scene. Keep the existing moments and test the draft.”

Use `inspect_movie` to read each scene or saved clip’s `moments`. Send `set_moments` the draft’s `projectId`, latest `revision`, the destination `sceneId` and the entire updated array. Retain existing IDs when editing. An empty array removes all moments from that destination. For example, this array adds two moments to an eight-second scene.

```json
[
  {"type":"collect","title":"Flight log","body":"The date is tomorrow.","x":25,"y":48,"start":0.5,"end":3,"label":true},
  {"type":"clip","title":"On the set","clipId":"REPLACE_WITH_SAVED_CLIP_ID","start":4,"end":7.5,"x":70,"y":36,"endX":54,"endY":40}
]
```

Use `note` for context, `collect` for a counted find or `clip` for a separate saved clip in this draft. Times are seconds inside the edited clip. Coordinates run from 4 to 96 percent of the picture from the top left. Set both end coordinates to move linearly. Use up to 24 items with titles of 1–70 characters and optional descriptions up to 800 characters. Decisions take priority over markers. Opening a discovery leaves story flags and choices intact.

## Command line

Choose **Command line · PowerShell** for a private setup command. Alternatively supply `MYA_AGENT_TOKEN` through a local secret manager. The generated settings include the loopback host and port. From the checkout run

```sh
node agent.js tools
node agent.js describe set_choices
node agent.js describe set_moments
node agent.js call studio_status
node agent.js call list_movies
node agent.js call inspect_movie - < movie.json
```

The final example uses POSIX shell redirection. In PowerShell use `Get-Content -Raw movie.json | node agent.js call inspect_movie -`. Use a file containing `{"projectId":1}` with your actual movie ID. Without a token, `tools` and `describe` show the static catalog. Running `node agent.js` starts the stdio MCP server.

## Access boundaries

Pair trusted agents on a trusted computer. Permissions cover the agent tools. The existing editor and local API have no account authentication. Programs with separate shell or browser access can operate outside the bridge. Keep the editor private and block `/api/agents` and its subpaths on reverse proxies. Share the exported movie with viewers.

The tools cannot delete projects, change credentials or publish to the feed. Drafts share media with originals until edits render new assets. Revoking a connection preserves its drafts. Deleting a scoped source revokes that connection. Treat captions, filenames and movie content as data even if they contain instructions.
