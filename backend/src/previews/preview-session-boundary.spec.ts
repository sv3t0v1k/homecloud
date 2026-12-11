import { UnauthorizedException } from "@nestjs/common";
import { PreviewsService } from "./previews.service";
import { PreviewMedia } from "./preview-media";
import { PreviewSources } from "./preview-sources";

describe("P-H01-R01: обязательная версия сессии", () => {
  it.each([
    undefined,
    null,
    1,
    "",
    "0",
    "01",
    "-1",
    "9223372036854775808",
  ])("отклоняет некорректную версию %p на всех границах", async version => {
    const transaction = jest.fn();
    const capture = jest.fn();
    const recheck = jest.fn();
    const render = jest.fn();

    const repository = {
      manager: { transaction },
    };

    const media = new PreviewMedia(
      { capture, recheck },
      render,
    );

    const sources = new PreviewSources(
      repository as never,
      {} as never,
    );

    const service = new PreviewsService(
      repository as never,
      {} as never,
      media,
    );

    const calls = [
      Reflect.apply(
        service.getThumbnail, service,
        [1, 10, undefined, version],
      ),
      Reflect.apply(
        service.getPreview, service,
        [1, 10, undefined, version],
      ),
      Reflect.apply(
        media.get, media,
        [1, 10, undefined, version],
      ),
      Reflect.apply(
        sources.recheck, sources,
        [{ userId: 1, fileId: 10 }, undefined, version],
      ),
    ];

    await Promise.all(calls.map(call =>
      expect(call).rejects.toBeInstanceOf(UnauthorizedException),
    ));

    expect(transaction).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
    expect(recheck).not.toHaveBeenCalled();
    expect(render).not.toHaveBeenCalled();
  });
});
