import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ApiError } from "../api/client";
import { UploadDropzone } from "../components/UploadDropzone";
import { MOCK_LAYERS } from "../api/mockData";

function tiff(name: string, size = 1024): File {
  return new File([new Uint8Array(size)], name, { type: "image/tiff" });
}

describe("UploadDropzone", () => {
  it("uploads only .tif/.tiff files, reports progress and refreshes the catalog", async () => {
    let finish: (() => void) | undefined;
    const upload = vi.fn((_files: File[], onProgress: (fraction: number) => void) => {
      onProgress(0.42);
      return new Promise<{ layers: typeof MOCK_LAYERS }>((resolve) => {
        finish = () => resolve({ layers: [MOCK_LAYERS[0]] });
      });
    });
    const onUploaded = vi.fn();
    render(<UploadDropzone upload={upload} onUploaded={onUploaded} />);

    fireEvent.change(screen.getByTestId("upload-input"), {
      target: { files: [tiff("ortho.TIF"), tiff("dem.tiff"), tiff("notes.txt")] },
    });

    expect(upload).toHaveBeenCalledTimes(1);
    expect(upload.mock.calls[0][0].map((f: File) => f.name)).toEqual(["ortho.TIF", "dem.tiff"]);
    expect(await screen.findByText("42%")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("notes.txt");

    finish?.();
    await waitFor(() => expect(onUploaded).toHaveBeenCalledWith([MOCK_LAYERS[0]]));
    expect(screen.queryByText("42%")).not.toBeInTheDocument();
  });

  it("shows a readable error for 413 responses without refreshing", async () => {
    const upload = vi.fn().mockRejectedValue(new ApiError(413, "File exceeds 10240 MB"));
    const onUploaded = vi.fn();
    render(<UploadDropzone upload={upload} onUploaded={onUploaded} />);

    fireEvent.drop(screen.getByTestId("upload-dropzone"), {
      dataTransfer: { files: [tiff("huge.tif")] },
    });

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("413");
    expect(alert).toHaveTextContent("File exceeds 10240 MB");
    expect(onUploaded).not.toHaveBeenCalled();
  });

  it("does not call the API when every file has a wrong extension", () => {
    const upload = vi.fn();
    render(<UploadDropzone upload={upload} onUploaded={vi.fn()} />);

    fireEvent.change(screen.getByTestId("upload-input"), {
      target: { files: [tiff("photo.jpg")] },
    });

    expect(upload).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("допускаются только .tif / .tiff");
  });
});
