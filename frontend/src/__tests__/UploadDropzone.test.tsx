import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ApiError } from "../api/client";
import { MAX_UPLOAD_BYTES, UploadDropzone } from "../components/UploadDropzone";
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
    expect(await screen.findByText("42 %")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("notes.txt");

    finish?.();
    await waitFor(() => expect(onUploaded).toHaveBeenCalledWith([MOCK_LAYERS[0]]));
    expect(screen.queryByText("42 %")).not.toBeInTheDocument();
  });

  it("shows a readable error for 413 responses without refreshing", async () => {
    const upload = vi.fn().mockRejectedValue(new ApiError(413, "File exceeds 10240 MB"));
    const onUploaded = vi.fn();
    render(<UploadDropzone upload={upload} onUploaded={onUploaded} />);

    fireEvent.drop(screen.getByTestId("upload-dropzone"), {
      dataTransfer: { files: [tiff("huge.tif")] },
    });

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Файл слишком большой для сервера");
    expect(alert).toHaveTextContent("Ответ сервера: File exceeds 10240 MB");
    expect(onUploaded).not.toHaveBeenCalled();
  });

  it("explains a rejected file in Russian and drops a bare status line from the proxy", async () => {
    const upload = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(400, "Uploaded file is not a valid TIFF/BigTIFF."))
      .mockRejectedValueOnce(new ApiError(413, "HTTP 413"));
    render(<UploadDropzone upload={upload} onUploaded={vi.fn()} />);

    fireEvent.change(screen.getByTestId("upload-input"), { target: { files: [tiff("bad.tif")] } });
    expect(await screen.findByRole("alert")).toHaveTextContent("Файл повреждён или это не GeoTIFF");

    fireEvent.change(screen.getByTestId("upload-input"), { target: { files: [tiff("big.tif")] } });
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("Файл слишком большой для сервера"),
    );
    expect(screen.getByRole("alert")).not.toHaveTextContent("HTTP 413");
  });

  it("aborts a running upload when the dropzone unmounts (API mode switch)", async () => {
    let received: AbortSignal | undefined;
    const upload = vi.fn(
      (_files: File[], _onProgress: (fraction: number) => void, signal: AbortSignal) => {
        received = signal;
        return new Promise<never>(() => undefined);
      },
    );
    const { unmount } = render(<UploadDropzone upload={upload} onUploaded={vi.fn()} />);

    fireEvent.change(screen.getByTestId("upload-input"), { target: { files: [tiff("big.tif")] } });
    await screen.findByRole("button", { name: "Отменить" });
    unmount();

    expect(received?.aborted).toBe(true);
  });

  it("cancels a running upload without reporting an error", async () => {
    const upload = vi.fn(
      (_files: File[], _onProgress: (fraction: number) => void, signal: AbortSignal) =>
        new Promise<never>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new ApiError(0, "Загрузка отменена")));
        }),
    );
    const onUploaded = vi.fn();
    render(<UploadDropzone upload={upload} onUploaded={onUploaded} />);

    fireEvent.change(screen.getByTestId("upload-input"), { target: { files: [tiff("big.tif")] } });
    fireEvent.click(await screen.findByRole("button", { name: "Отменить" }));

    expect(await screen.findByText("Загрузка отменена.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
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

  it("rejects empty and oversized files before sending a byte", () => {
    const upload = vi.fn().mockReturnValue(new Promise(() => undefined));
    render(<UploadDropzone upload={upload} onUploaded={vi.fn()} />);
    const huge = tiff("огромный ортофотоплан.tif", 1);
    Object.defineProperty(huge, "size", { value: MAX_UPLOAD_BYTES + 1 });

    fireEvent.change(screen.getByTestId("upload-input"), {
      target: { files: [tiff("пустой.tif", 0), huge, tiff("ok.tif")] },
    });

    expect(upload).toHaveBeenCalledTimes(1);
    expect(upload.mock.calls[0][0].map((f: File) => f.name)).toEqual(["ok.tif"]);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("«пустой.tif»: файл пустой");
    expect(alert).toHaveTextContent("«огромный ортофотоплан.tif»: больше 10 ГБ");
  });

  it("explains a drop during a running upload instead of ignoring it", () => {
    const upload = vi.fn().mockReturnValue(new Promise(() => undefined));
    render(<UploadDropzone upload={upload} onUploaded={vi.fn()} />);
    const input = screen.getByTestId("upload-input");

    fireEvent.change(input, { target: { files: [tiff("a.tif")] } });
    fireEvent.drop(screen.getByTestId("upload-dropzone"), {
      dataTransfer: { files: [tiff("b.tif")] },
    });

    expect(upload).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/Дождитесь окончания текущей загрузки/)).toBeInTheDocument();
  });
});
