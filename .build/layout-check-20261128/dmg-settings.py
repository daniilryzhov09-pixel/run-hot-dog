format = "UDZO"
filesystem = "HFS+"

files = [(defines["app"], "Run, Hot-Dog!.app")]
symlinks = {"Applications": "/Applications"}

background = defines["background"]
window_rect = ((100, 100), (840, 540))
show_status_bar = False
show_tab_view = False
show_toolbar = False
show_pathbar = False
show_sidebar = False

default_view = "icon-view"
arrange_by = None
icon_size = 104
text_size = 14
icon_locations = {"Run, Hot-Dog!.app": (235, 408), "Applications": (605, 408)}
