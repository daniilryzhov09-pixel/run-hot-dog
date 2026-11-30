#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>

static NSURL *PassCommandsDirectory(void) {
    NSString *identifier = NSBundle.mainBundle.bundleIdentifier;
    if (!identifier) return nil;

    NSURL *support = [NSFileManager.defaultManager URLsForDirectory:NSApplicationSupportDirectory
                                                         inDomains:NSUserDomainMask].firstObject;
    NSURL *appSupport = [support URLByAppendingPathComponent:identifier isDirectory:YES];
    return [appSupport URLByAppendingPathComponent:@"PassCommands" isDirectory:YES];
}

static int QueuePassCommand(NSString *command) {
    NSURL *directory = PassCommandsDirectory();
    if (!directory) {
        fprintf(stderr, "Run, Hot-Dog!: не найден каталог команд приложения.\n");
        return 1;
    }

    NSError *error;
    if (![NSFileManager.defaultManager createDirectoryAtURL:directory
                                withIntermediateDirectories:YES
                                                 attributes:@{NSFilePosixPermissions: @0700}
                                                      error:&error]) {
        fprintf(stderr, "Run, Hot-Dog!: %s\n", error.localizedDescription.UTF8String);
        return 1;
    }

    NSTimeInterval timestamp = NSDate.date.timeIntervalSince1970;
    NSString *name = [NSString stringWithFormat:@"%020.0f-%@.pass-command",
                      timestamp * 1000000, NSUUID.UUID.UUIDString];
    NSURL *request = [directory URLByAppendingPathComponent:name];
    if (![command writeToURL:request atomically:YES encoding:NSUTF8StringEncoding error:&error]) {
        fprintf(stderr, "Run, Hot-Dog!: %s\n", error.localizedDescription.UTF8String);
        return 1;
    }
    return 0;
}

@interface GameApplication : NSObject <NSApplicationDelegate, WKNavigationDelegate>
@property(nonatomic, strong) NSWindow *window;
@property(nonatomic, strong) WKWebView *webView;
@property(nonatomic, strong) NSURL *gameURL;
@property(nonatomic) BOOL gameLoaded;
@property(nonatomic) BOOL applyingPassCommand;
@end

@implementation GameApplication

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    NSBundle *bundle = NSBundle.mainBundle;
    self.gameURL = [bundle URLForResource:@"run-hot-dog" withExtension:@"html"];
    if (!self.gameURL) {
        [NSApp terminate:nil];
        return;
    }

    NSString *title = [bundle objectForInfoDictionaryKey:@"CFBundleName"] ?:
        [bundle objectForInfoDictionaryKey:@"CFBundleDisplayName"] ?: @"Run, Hot-Dog!";
    NSMenu *menuBar = [[NSMenu alloc] init];
    NSMenuItem *gameItem = [[NSMenuItem alloc] init];
    [menuBar addItem:gameItem];
    NSApp.mainMenu = menuBar;

    NSMenu *gameMenu = [[NSMenu alloc] initWithTitle:title];
    [gameMenu addItemWithTitle:[@"Quit " stringByAppendingString:title]
                       action:@selector(terminate:)
                keyEquivalent:@"q"];
    gameItem.submenu = gameMenu;

    NSRect frame = NSMakeRect(0, 0, 1100, 700);
    NSWindowStyleMask style = NSWindowStyleMaskTitled | NSWindowStyleMaskClosable |
        NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable;
    self.window = [[NSWindow alloc] initWithContentRect:frame
                                              styleMask:style
                                                backing:NSBackingStoreBuffered
                                                  defer:NO];
    self.window.releasedWhenClosed = NO;
    self.window.title = title;
    self.window.collectionBehavior = NSWindowCollectionBehaviorFullScreenPrimary;
    [self.window center];

    WKWebViewConfiguration *configuration = [[WKWebViewConfiguration alloc] init];
    self.webView = [[WKWebView alloc] initWithFrame:frame configuration:configuration];
    self.webView.navigationDelegate = self;
    [self.webView loadFileURL:self.gameURL allowingReadAccessToURL:bundle.resourceURL];
    self.window.contentView = self.webView;
    [self.window makeFirstResponder:self.webView];
    [self.window makeKeyAndOrderFront:nil];
    if (@available(macOS 14.0, *)) [NSApp activate];
    else [NSApp activateIgnoringOtherApps:YES];
}

- (BOOL)applicationShouldHandleReopen:(NSApplication *)application hasVisibleWindows:(BOOL)visible {
    [self processPassCommands];
    return YES;
}

- (BOOL)applicationShouldTerminateAfterLastWindowClosed:(NSApplication *)application {
    return YES;
}

- (void)webView:(WKWebView *)webView didStartProvisionalNavigation:(WKNavigation *)navigation {
    self.gameLoaded = NO;
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
    self.gameLoaded = [webView.URL.URLByStandardizingPath isEqual:self.gameURL.URLByStandardizingPath];
    [self processPassCommands];
}

- (void)processPassCommands {
    if (!self.gameLoaded || self.applyingPassCommand) return;
    NSURL *directory = PassCommandsDirectory();
    if (!directory) return;

    NSFileManager *files = NSFileManager.defaultManager;
    NSArray<NSURL *> *requests = [files contentsOfDirectoryAtURL:directory
                                      includingPropertiesForKeys:nil
                                                         options:NSDirectoryEnumerationSkipsHiddenFiles
                                                           error:NULL];
    requests = [requests sortedArrayUsingComparator:^NSComparisonResult(NSURL *left, NSURL *right) {
        return [left.lastPathComponent compare:right.lastPathComponent options:NSLiteralSearch];
    }];

    for (NSURL *request in requests) {
        if (![request.pathExtension isEqualToString:@"pass-command"]) continue;
        NSString *command = [NSString stringWithContentsOfURL:request encoding:NSUTF8StringEncoding error:NULL];
        if (![@[@"reset", @"unlock", @"reset-unlock", @"reset-max"] containsObject:command]) continue;

        self.applyingPassCommand = YES;
        NSDictionary *arguments = @{@"command": command, @"requestId": request.lastPathComponent};
        [self.webView callAsyncJavaScript:@"return typeof window.runHotDogPassCommand === 'function' && window.runHotDogPassCommand(command, requestId);"
                               arguments:arguments
                                 inFrame:nil
                          inContentWorld:WKContentWorld.pageWorld
                       completionHandler:^(id result, NSError *error) {
            self.applyingPassCommand = NO;
            if (error || ![result isEqual:@YES]) {
                NSLog(@"Run, Hot-Dog!: pass command %@ pending (%@)", command, error ?: @"no acknowledgement");
                return;
            }

            NSError *removalError;
            if (![files removeItemAtURL:request error:&removalError]) {
                NSLog(@"Run, Hot-Dog!: unable to remove pass command after applying it (%@)", removalError);
                return;
            }
            [self processPassCommands];
        }];
        break;
    }
}

@end

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        if (argc == 2) {
            if (strcmp(argv[1], "--reset-pass") == 0) return QueuePassCommand(@"reset");
            if (strcmp(argv[1], "--unlock-pass") == 0) return QueuePassCommand(@"unlock");
            if (strcmp(argv[1], "--reset-unlock-pass") == 0) return QueuePassCommand(@"reset-unlock");
            if (strcmp(argv[1], "--reset-max-pass") == 0) return QueuePassCommand(@"reset-max");
        }

        NSApplication *application = NSApplication.sharedApplication;
        [application setActivationPolicy:NSApplicationActivationPolicyRegular];
        GameApplication *delegate = [[GameApplication alloc] init];
        application.delegate = delegate;
        [application run];
    }
    return 0;
}
