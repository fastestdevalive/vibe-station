## Project icon

This project has no icon yet. Look in this project's path for its app icon (e.g. iOS `AppIcon.appiconset`, Android `mipmap-*`, web `favicon` / `logo.svg`, Tauri/Electron icons) and set it once:

    vst project icon "$VST_PROJECT" <path> --if-unset

- If no icon file exists, pick the closest placeholder glyph (`folder`, `code`, `globe`, `rocket`, `flask`, `book`, `pen`, `palette`, `film`, `term`, `grid`) instead:

    vst project icon "$VST_PROJECT" --placeholder <glyph> --if-unset

- Ignore a `409` conflict (another agent set it first) and carry on with your task.
