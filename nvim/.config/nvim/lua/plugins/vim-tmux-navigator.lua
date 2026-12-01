return {
  "christoomey/vim-tmux-navigator",
  lazy = false,
  init = function()
    vim.g.tmux_navigator_no_mappings = 1
  end,
  config = function()
    -- expand() would itself expand the wildcards (one path per checkout, newline-joined)
    local pattern = vim.fn.expand "~"
      .. "/.config/herdr/plugins/github-installations/vim-herdr-navigation-*/*/checkout/editor/nvim.lua"
    local matches = vim.fn.glob(pattern, false, true)
    -- Updates leave older checkouts behind: use the newest
    table.sort(matches, function(a, b)
      return vim.fn.getftime(a) < vim.fn.getftime(b)
    end)
    if #matches > 0 then
      dofile(matches[#matches])
    end
  end,
}
