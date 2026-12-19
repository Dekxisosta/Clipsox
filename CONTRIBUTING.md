# Contributing to Clipsox

Bug reports, ideas and pull requests are welcome.

> [!IMPORTANT]
> Clipsox is for saving videos people own or may save. Changes that get around DRM, paywalls or private videos won't be accepted.

## Reporting a bug

[Open an issue](https://github.com/Dekxisosta/Clipsox/issues/new) with:

- what you did, what you expected, and what happened instead
- the Clipsox and yt-dlp versions, from **Settings > Updates**
- the exact error message, if there was one

> [!TIP]
> If downloads suddenly fail, update yt-dlp from **Settings > Updates** first. That usually fixes it.

> [!WARNING]
> Issues are public. Remove names, folder paths and private links from screenshots and messages.

## Making a change

For anything large, open an issue first so we can agree on it before you spend time on it.

1. Fork the repository and set it up as the [README](README.md#build-it) describes.
2. Make a branch named like your commit: `git switch -c fix/queue-order`.
3. Make the change and try it in the app with `npm run dev`.
4. Run the backend's tests, after the app has been run or built once:

   ```powershell
   cd src-tauri
   cargo test
   ```

5. Commit it in the [form below](#commits).
6. Open a pull request that says what changed, why, and how you tested it. Add a screenshot if it changes how something looks.

> [!NOTE]
> The interface has no automated tests, so please click through whatever you changed, in a narrow window as well as a wide one.

## Style

**Code**
- The interface is plain JavaScript modules. No framework, bundler or npm packages at runtime.
- Add a dependency only when writing the thing yourself would clearly be worse.
- Comments say why, not what.
- Anything from outside, such as links, file paths and yt-dlp's output, is checked in Rust before it's used.
- Deleting always goes to the Recycle Bin, and saving never replaces a file that's already there.

**Design**
- Square corners, layered greys, no accent color. Thumbnails stay in color.
- Use the color variables at the top of `ui/style.css`, so light and dark both work.
- Everything has to be reachable from the keyboard.

**Words**
- Short, plain sentences. Say what happened and what to do next.
- Buttons name what they do: "Delete", not "OK".

## Commits

Write every commit as one line in this form:

```text
type(category): present-tense verb and a short description
```

```text
feat(player): add a sleep timer
fix(library): keep the current song when shuffling
docs(readme): explain how to build the installer
```

| Type | Use it for |
|---|---|
| `feat` | Something new people can do |
| `fix` | A bug that's gone |
| `docs` | README, CONTRIBUTING and other writing |
| `style` | Formatting only, with no change in how the code works |
| `refactor` | Code reorganized without changing what it does |
| `perf` | The same thing, faster or lighter |
| `test` | Tests added or changed |
| `build` | Dependencies, packaging and the installer |
| `chore` | Upkeep that fits nowhere else |

The category is the part of the app you changed: `download`, `follow`, `library`, `player`, `editor`, `joiner`, `tools`, `settings`, `extension`, `ui` or `backend`. For docs, name the file, such as `readme`.

- Start the description with a present-tense verb: "add", not "added" or "adds".
- Use lowercase, no full stop, and at most 72 characters in all.
- Make one change per commit. If the line needs an "and", it's probably two commits.
- Add a body after a blank line only when the reason isn't obvious.
- Mark a change that breaks saved settings or projects with `!`, as in `feat(editor)!: change the project format`, and explain it in the body.
- Link an issue in the body with `Closes #12`.

Give pull requests a title in the same form.

> [!CAUTION]
> Never commit installers, signing keys (`*.key`) or anything from `src-tauri/bin`. They're ignored by Git, so don't force them in.

## License

By contributing, you agree that your work is shared under the [MIT license](LICENSE).
