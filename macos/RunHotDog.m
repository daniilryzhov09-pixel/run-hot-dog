#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#include <arpa/inet.h>

static NSString *const MultiplayerBridge = @"hotDogMultiplayer";
static NSString *const NetworkStarting = @"starting";
static NSString *const NetworkReady = @"ready";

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

@interface GameApplication : NSObject <NSApplicationDelegate, WKNavigationDelegate, WKScriptMessageHandler>
@property(nonatomic, strong) NSWindow *window;
@property(nonatomic, strong) WKWebView *webView;
@property(nonatomic, strong) NSURL *gameURL;
@property(nonatomic) BOOL gameLoaded;
@property(nonatomic) BOOL applyingPassCommand;
@property(nonatomic, strong) NSTask *networkTask;
@property(nonatomic, strong) NSFileHandle *networkInput;
@property(nonatomic, strong) NSFileHandle *networkOutput;
@property(nonatomic, strong) NSMutableData *networkGreeting;
@property(nonatomic, copy) NSDictionary *networkInfo;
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

    NSMenuItem *editItem = [[NSMenuItem alloc] init];
    [menuBar addItem:editItem];
    NSMenu *editMenu = [[NSMenu alloc] initWithTitle:@"Edit"];
    [editMenu addItemWithTitle:@"Cut" action:@selector(cut:) keyEquivalent:@"x"];
    [editMenu addItemWithTitle:@"Copy" action:@selector(copy:) keyEquivalent:@"c"];
    [editMenu addItemWithTitle:@"Paste" action:@selector(paste:) keyEquivalent:@"v"];
    [editMenu addItemWithTitle:@"Select All" action:@selector(selectAll:) keyEquivalent:@"a"];
    editItem.submenu = editMenu;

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
    [configuration.userContentController addScriptMessageHandler:self name:MultiplayerBridge];
    self.webView = [[WKWebView alloc] initWithFrame:frame configuration:configuration];
    self.webView.navigationDelegate = self;
    [self startNetwork];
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

- (void)applicationWillTerminate:(NSNotification *)notification {
    [self.webView.configuration.userContentController removeScriptMessageHandlerForName:MultiplayerBridge];
    [self stopNetwork];
}

- (BOOL)isGameURL:(NSURL *)url {
    return url.isFileURL && [url.host ?: @"" isEqualToString:self.gameURL.host ?: @""] &&
        [url.URLByStandardizingPath.path isEqualToString:self.gameURL.URLByStandardizingPath.path];
}

- (void)webView:(WKWebView *)webView
    decidePolicyForNavigationAction:(WKNavigationAction *)action
    decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
    BOOL trusted = action.targetFrame.isMainFrame && [self isGameURL:action.request.URL];
    decisionHandler(trusted ? WKNavigationActionPolicyAllow : WKNavigationActionPolicyCancel);
}

- (void)webView:(WKWebView *)webView didStartProvisionalNavigation:(WKNavigation *)navigation {
    self.gameLoaded = NO;
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
    self.gameLoaded = [self isGameURL:webView.URL];
    [self publishNetworkInfo];
    [self processPassCommands];
}

- (void)publishNetworkInfo {
    if (!self.gameLoaded || !self.networkInfo) return;
    [self.webView callAsyncJavaScript:@"window.runHotDogNetwork?.(networkInfo)"
                           arguments:@{@"networkInfo": self.networkInfo}
                             inFrame:nil
                      inContentWorld:WKContentWorld.pageWorld
                   completionHandler:nil];
}

- (void)setNetworkStatus:(NSString *)status {
    self.networkInfo = @{@"status": status};
    [self publishNetworkInfo];
}

- (void)stopNetwork {
    NSTask *task = self.networkTask;
    self.networkTask = nil;
    self.networkOutput.readabilityHandler = nil;
    self.networkOutput = nil;
    self.networkGreeting = nil;
    [self.networkInput closeFile];
    self.networkInput = nil;
    if (task.running) [task terminate];
}

- (void)receiveNetworkGreeting:(NSData *)data {
    if (![self.networkInfo[@"status"] isEqual:NetworkStarting]) return;
    [self.networkGreeting appendData:data];
    const char newline = '\n';
    NSRange eol = [self.networkGreeting rangeOfData:[NSData dataWithBytes:&newline length:1]
                                           options:0
                                             range:NSMakeRange(0, self.networkGreeting.length)];
    if (eol.location == NSNotFound && self.networkGreeting.length <= 1024) return;
    if (eol.location <= 1024) {
        NSData *line = [self.networkGreeting subdataWithRange:NSMakeRange(0, eol.location)];
        id greeting = [NSJSONSerialization JSONObjectWithData:line options:0 error:NULL];
        if ([greeting isKindOfClass:NSDictionary.class]) {
            id port = greeting[@"port"], address = greeting[@"address"], key = greeting[@"key"];
            struct in_addr ipv4;
            if ([port isKindOfClass:NSNumber.class] && [port integerValue] > 0 && [port integerValue] <= 65535 &&
                [key isKindOfClass:NSString.class] && [key length] == 48 &&
                [address isKindOfClass:NSString.class] &&
                ([address length] == 0 || inet_pton(AF_INET, [address UTF8String], &ipv4) == 1)) {
                self.networkGreeting = nil;
                self.networkInfo = @{@"status": NetworkReady, @"port": port, @"address": address, @"key": key};
                [self publishNetworkInfo];
                return;
            }
        }
    }
    [self stopNetwork];
    [self setNetworkStatus:@"failed"];
}

- (void)startNetwork {
    if (self.networkTask.running) {
        [self publishNetworkInfo];
        return;
    }
    NSString *nodePath = nil;
    for (NSString *path in @[@"/opt/homebrew/bin/node", @"/usr/local/bin/node"]) {
        if ([NSFileManager.defaultManager isExecutableFileAtPath:path]) {
            nodePath = path;
            break;
        }
    }
    if (!nodePath) {
        [self setNetworkStatus:@"missing-node"];
        return;
    }

    NSURL *resources = NSBundle.mainBundle.resourceURL;
    NSURL *server = [resources URLByAppendingPathComponent:@"server/server.js"];
    [self setNetworkStatus:NetworkStarting];
    NSPipe *input = [NSPipe pipe], *output = [NSPipe pipe];
    NSTask *task = [[NSTask alloc] init];
    task.executableURL = [NSURL fileURLWithPath:nodePath];
    task.currentDirectoryURL = resources;
    task.arguments = @[server.path, @"--launcher"];
    task.environment = @{@"PATH": @"/usr/bin:/bin:/usr/sbin:/sbin"};
    task.standardInput = input;
    task.standardOutput = output;
    self.networkTask = task;
    self.networkInput = input.fileHandleForWriting;
    self.networkOutput = output.fileHandleForReading;
    self.networkGreeting = [NSMutableData data];
    __weak GameApplication *weakSelf = self;
    __weak NSTask *weakTask = task;
    self.networkOutput.readabilityHandler = ^(NSFileHandle *handle) {
        NSData *data = handle.availableData;
        if (!data.length) handle.readabilityHandler = nil;
        dispatch_async(dispatch_get_main_queue(), ^{
            GameApplication *app = weakSelf;
            NSTask *current = weakTask;
            if (current && app.networkTask == current && data.length) [app receiveNetworkGreeting:data];
        });
    };
    task.terminationHandler = ^(NSTask *finished) {
        dispatch_async(dispatch_get_main_queue(), ^{
            GameApplication *app = weakSelf;
            if (app.networkTask != finished) return;
            NSLog(@"Run, Hot-Dog!: multiplayer server exited with status %d", finished.terminationStatus);
            [app stopNetwork];
            [app setNetworkStatus:@"failed"];
        });
    };
    NSError *error = nil;
    if (![task launchAndReturnError:&error]) {
        NSLog(@"Run, Hot-Dog!: unable to start multiplayer server (%@)", error);
        [self stopNetwork];
        [self setNetworkStatus:@"failed"];
        return;
    }
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 8 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        GameApplication *app = weakSelf;
        NSTask *current = weakTask;
        if (!current || app.networkTask != current || ![app.networkInfo[@"status"] isEqual:NetworkStarting]) return;
        [app stopNetwork];
        [app setNetworkStatus:@"failed"];
    });
}

- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message {
    if (![message.name isEqualToString:MultiplayerBridge] || message.webView != self.webView ||
        !message.frameInfo.isMainFrame || ![self isGameURL:message.frameInfo.request.URL] ||
        ![message.body isKindOfClass:NSDictionary.class]) return;
    NSDictionary *body = message.body;
    if ([body[@"type"] isEqual:@"start"]) {
        [self startNetwork];
    } else if ([body[@"type"] isEqual:@"open"]) {
        id link = body[@"url"];
        if (![link isKindOfClass:NSString.class] || [link length] > 4096) return;
        NSURLComponents *url = [NSURLComponents componentsWithString:link];
        struct in_addr ipv4;
        if ([url.scheme.lowercaseString isEqualToString:@"http"] && url.host.length &&
            inet_pton(AF_INET, url.host.UTF8String, &ipv4) == 1 &&
            (!url.port || (url.port.integerValue > 0 && url.port.integerValue <= 65535)) &&
            !url.user && !url.password && [@[@"/", @"/run-hot-dog.html"] containsObject:url.path ?: @""]) {
            [NSWorkspace.sharedWorkspace openURL:url.URL];
        }
    } else if ([body[@"type"] isEqual:@"copy"]) {
        id link = body[@"text"];
        BOOL copied = NO;
        if ([link isKindOfClass:NSString.class] && [link length] <= 4096) {
            NSURL *url = [NSURL URLWithString:link];
            if (url.host.length && [@[@"http", @"https"] containsObject:url.scheme.lowercaseString]) {
                NSPasteboard *clipboard = NSPasteboard.generalPasteboard;
                [clipboard clearContents];
                copied = [clipboard setString:link forType:NSPasteboardTypeString];
            }
        }
        [self.webView callAsyncJavaScript:@"window.runHotDogCopied?.(copied)"
                               arguments:@{@"copied": @(copied)}
                                 inFrame:nil
                          inContentWorld:WKContentWorld.pageWorld
                       completionHandler:nil];
    }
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
