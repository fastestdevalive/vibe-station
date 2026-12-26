## Project icon

This project has no icon yet. **Search the project for its app icon before anything else**, and do not choose a placeholder without having searched:

    git ls-files | grep -iE '(app-?icon|ic_launcher|apple-touch-icon|favicon|logo|icon)[^/]*\.(png|svg|webp|jpe?g|ico)$'

(Without git, use `find`, skipping `node_modules` and build output.) Set the best hit (a square app icon beats a logo, which beats a favicon; 512 KB at most):

    vst project icon "$VST_PROJECT" <path> --if-unset

- Only when the search finds no image that is this project's icon, pick the closest placeholder glyph (`folder`, `code`, `globe`, `rocket`, `flask`, `book`, `pen`, `palette`, `film`, `term`, `grid`):

    vst project icon "$VST_PROJECT" --placeholder <glyph> --if-unset

- Ignore a `409` conflict (another agent set it first) and carry on with your task.
