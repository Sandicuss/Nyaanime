function normalizeDownloadFileIndexes(value) {
  if (value === undefined || value === null) {
    return null;
  }

  const values = Array.isArray(value) ? value : [value];
  const indexes = values.map((entry) => Number(entry));

  if (
    indexes.length === 0 ||
    indexes.some((index) => !Number.isInteger(index) || index < 0)
  ) {
    throw new Error("Invalid download file selection");
  }

  return [...new Set(indexes)].sort((left, right) => left - right);
}

function areDownloadFileSelectionsEqual(left, right) {
  if (left === null || right === null) {
    return left === right;
  }

  return (
    left.length === right.length &&
    left.every((fileIndex, index) => fileIndex === right[index])
  );
}

function createDownloadFileSelection(torrent, fileIndexes) {
  if (fileIndexes === null) {
    return null;
  }

  const files = fileIndexes.map((fileIndex) => torrent.files[fileIndex]);

  if (files.some((file) => !file)) {
    throw new Error("One or more selected download files were not found");
  }

  const selection = {
    fileIndexes,
    files,
    get done() {
      return files.every((file) => file.done);
    },
    get downloaded() {
      return files.reduce(
        (total, file) =>
          total + Math.min(Number(file.downloaded) || 0, Number(file.length) || 0),
        0,
      );
    },
    get length() {
      return files.reduce((total, file) => total + (Number(file.length) || 0), 0);
    },
    get name() {
      return files.length === 1
        ? files[0].name
        : `${files.length} selected files`;
    },
    get progress() {
      return selection.length > 0 ? selection.downloaded / selection.length : 1;
    },
    deselect() {
      for (const file of files) {
        file.deselect();
      }
    },
    select(priority) {
      for (const file of files) {
        file.select(priority);
      }
    },
  };

  return selection;
}

module.exports = {
  areDownloadFileSelectionsEqual,
  createDownloadFileSelection,
  normalizeDownloadFileIndexes,
};
