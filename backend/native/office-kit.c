/*
 * Minimal adapter to LibreOfficeKit's documented stable C ABI. The exact
 * leading members of 25.8's public interface are sufficient; never invoke
 * an extended member until its size and pointer are verified.
 * ABI reference:
 * https://github.com/LibreOffice/core/blob/libreoffice-25.8.7.3/include/LibreOfficeKit/LibreOfficeKit.h
 * LOK intentionally initializes the desktop without an IPC listener:
 * https://github.com/LibreOffice/core/blob/libreoffice-25.8.7.3/desktop/source/lib/init.cxx
 * This executable is only invoked through office-decoder's strict native
 * confinement. No user paths, URL, options, or commands are accepted.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <limits.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

typedef struct _LibreOfficeKit Kit;
typedef struct _LibreOfficeKitDocument Document;
typedef struct {
    size_t bytes;
    void (*close)(Kit *);
    Document *(*load_basic)(Kit *, const char *);
    char *(*error)(Kit *);
    Document *(*load_options)(Kit *, const char *, const char *);
    void (*free_error)(char *);
} KitOps;
typedef struct {
    size_t bytes;
    void (*close)(Document *);
    int (*export_copy)(Document *, const char *, const char *, const char *);
    int (*type)(Document *);
} DocOps;
struct _LibreOfficeKit { KitOps *ops; };
struct _LibreOfficeKitDocument { DocOps *ops; };
typedef Kit *(*Init)(const char *, const char *);

static int refuse(const char *phase) {
    fprintf(stderr, "Office conversion denied at %s\n", phase);
    return 2;
}

int main(int argc, char **argv) {
    if (argc != 2) return refuse("arguments");
    int type = -1;
    if (!strcmp(argv[1], "docx")) type = 0;
    else if (!strcmp(argv[1], "xlsx")) type = 1;
    else if (!strcmp(argv[1], "pptx")) type = 2;
    if (type < 0) return refuse("format");

    /* office-decoder has already chdir'd to the verified private job. */
    char dir[PATH_MAX], input[PATH_MAX + 32], output[PATH_MAX + 32], profile[PATH_MAX + 32];
    if (!getcwd(dir, sizeof(dir)) || strncmp(dir, "/tmp/hc-preview-", 16))
        return refuse("directory");
    if (snprintf(input, sizeof(input), "file://%s/input.%s", dir, argv[1]) >= (int)sizeof(input) ||
        snprintf(output, sizeof(output), "file://%s/input.pdf", dir) >= (int)sizeof(output) ||
        snprintf(profile, sizeof(profile), "file://%s/profile", dir) >= (int)sizeof(profile))
        return refuse("length");

    const char *install = "/usr/lib/libreoffice/program";
    /* Fixed distribution library alternatives, never from a document. */
    void *lib = dlopen("/usr/lib/libreoffice/program/libsofficeapp.so", RTLD_LAZY | RTLD_LOCAL);
    if (!lib) lib = dlopen("/usr/lib/libreoffice/program/libmergedlo.so", RTLD_LAZY | RTLD_LOCAL);
    if (!lib) return refuse("library");
    Init start = (Init)dlsym(lib, "libreofficekit_hook_2");
    if (!start) return refuse("hook");
    Kit *kit = start(install, profile);
    if (!kit || !kit->ops || kit->ops->bytes < offsetof(KitOps, load_options) + sizeof(kit->ops->load_options) ||
        !kit->ops->load_options || !kit->ops->close) return refuse("init");
    /* LOK translates this into MacroExecutionMode NEVER_EXECUTE. The
     * independent package gate and socket-free sandbox remain mandatory. */
    Document *doc = kit->ops->load_options(kit, input, "Language=en-US,EnableMacrosExecution=false");
    if (!doc || !doc->ops || doc->ops->bytes < offsetof(DocOps, type) + sizeof(doc->ops->type) ||
        !doc->ops->type || !doc->ops->export_copy || !doc->ops->close || doc->ops->type(doc) != type)
        return refuse("load");

    const char *options = type == 1
        ? "{\"SinglePageSheets\":{\"type\":\"boolean\",\"value\":\"true\"},\"ExportFormFields\":{\"type\":\"boolean\",\"value\":\"false\"}}"
        : type == 2
        ? "{\"ExportHiddenSlides\":{\"type\":\"boolean\",\"value\":\"true\"},\"ExportFormFields\":{\"type\":\"boolean\",\"value\":\"false\"}}"
        : "{\"ExportFormFields\":{\"type\":\"boolean\",\"value\":\"false\"}}";
    /* Export copy, not TakeOwnership/save of the original. */
    int result = doc->ops->export_copy(doc, output, "pdf", options);
    if (!result) return refuse("export");
    doc->ops->close(doc);
    kit->ops->close(kit);
    return 0;
}
