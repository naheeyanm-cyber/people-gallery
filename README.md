# People Gallery

A desktop photo gallery for Windows that groups photos by the people in them. Face detection runs on your PC, offline.

## Features
- Groups faces into people, with rename and drag-to-merge
- Coloured tags and tag filters, with search and sort
- Photo viewer with face boxes
- Drag to select photos, right-click to tag photos or people
- Export to folders by tag and person
- Dark and light themes

## Run it
Needs [Node.js](https://nodejs.org).

```
npm install
npm start
```

## Build the Windows app
```
npm run package
```

The app is written to `dist/PeopleGallery-win32-x64/`.

## Credits
Face detection uses [@vladmandic/face-api](https://github.com/vladmandic/face-api) (MIT, see `app/vendor/face-api.LICENSE`).

## License
MIT, see [LICENSE](LICENSE).
